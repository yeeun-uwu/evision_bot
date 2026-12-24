import { setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseNames } from "../src/teams.ts";
import {
  fixture,
  until,
  click,
  command,
  id,
  member,
  guild,
  staff,
  app,
  forum,
} from "./fixture.mjs";

test("입력 정규화, 중복과 잘못된 일괄 요청 처리", () => {
  assert.deepEqual(parseNames(" 기획, 기획, Ａ, a, 개발  1 ", true), ["기획", "a", "개발 1"]);
  for (const v of ["", "a,b", "@everyone", "a\u200bb", "x".repeat(31)])
    assert.equal(parseNames(v, false), null);
  assert.equal(parseNames("가,,나", true), null);
  assert.equal(parseNames(Array(21).fill("팀").join(","), true), null);
});
test("서명, PING, 서버와 요청별 권한 확인", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.send({ type: 1 }), { type: 1 });
  assert.equal(await f.send({ type: 1 }, { invalid: true }), 401);
  assert.equal(await f.send({ type: 1 }, { age: 360 }), 401);
  for (const name of ["생성", "일괄", "현황", "갱신"]) {
    const denied = await f.send(command(name, "기획", member));
    assert.equal(denied.type, 4);
    assert.equal(denied.data.flags, 64);
  }
  assert.equal((await f.send({ ...command("생성", "기획"), guild_id: id() })).type, 4);
  assert.equal((await f.send(command("일괄", "기획,,개발"))).type, 4);
  assert.equal(f.calls.length, 0);
  assert.match(await f.act(command("현황", "", { ...member, permissions: "8" })), /완료 0/);
});
test("일괄 생성, Cron, 비공개 권한, 팀별 참여·탈퇴와 요청 재전송", async (t) => {
  const f = await fixture(t);
  await f.act(command("일괄", "기획,개발,기획"));
  await until(async () => f.boards.size === 1 && (await f.idle()));
  await f.cron();
  await f.settled();
  const teams = await f.rows();
  assert.equal(teams.length, 2);
  for (const team of teams) {
    assert.equal(team.error, null);
    const created = f.channels.filter(
      (c) => c.id === team.category || c.parent_id === team.category,
    );
    assert.deepEqual(
      created.map((c) => [c.name, c.type]),
      [
        [team.name, 4],
        ["팀-채팅", 0],
        ["회의인증", 0],
        ["개인인증", 0],
        ["회의실", 2],
      ],
    );
    for (const channel of created) {
      const perms = channel.permission_overwrites;
      assert.deepEqual(
        perms.map((p) => p.id),
        [guild, staff, team.role, app],
      );
      assert.equal(perms[0].deny, "1024");
      assert.equal(perms[3].type, 1);
      for (const p of perms.slice(1, 3)) assert.equal(BigInt(p.allow) & 1024n, 1024n);
    }
  }
  assert.equal(f.channels.length, 12);
  assert.ok(f.calls.every((c) => !c.path.includes(forum)));
  const [[mid, board]] = f.boards;
  assert.equal(board.components.length, 2);
  const join = { ...click(mid, teams[0].id), id: id() };
  await f.act(join);
  await f.act(click(mid, teams[1].id));
  assert.deepEqual(f.assigned, new Set(teams.map((t) => t.role)));
  await f.act(click(mid, teams[0].id, "leave"));
  await f.send(join);
  await f.act(command("현황"));
  assert.deepEqual(f.assigned, new Set([teams[1].role]));
  assert.match(await f.act(click(id(), teams[0].id)), /현재 참여판/);
  f.roles[1].permissions = "8";
  assert.match(await f.act(click(mid, teams[0].id)), /역할이 변경/);
  assert.equal(f.assigned.size, 1);
});

test("채널 생성 도중 실패한 팀만 재개하고 중복 요청을 무시", async (t) => {
  const f = await fixture(t);
  f.faults.set("개인인증", 403);
  await f.act(command("생성", "디자인"));
  await f.settled();
  const [partial] = await f.rows();
  assert.match(partial.error, /403/);
  assert.ok(partial.meeting);
  assert.equal(partial.personal, null);
  assert.equal(f.boards.size, 0);
  assert.match(await f.act(command("생성", "디자인")), /재시도 1팀/);
  await f.settled();
  const [done] = await f.rows();
  assert.equal(done.error, null);
  assert.equal(done.meeting, partial.meeting);
  assert.equal(done.slot, 0);
  assert.match(await f.act(command("생성", "디자인")), /재시도 0팀/);
  assert.equal(f.roles.length, 2);
  assert.equal(f.channels.length, 7);
});
test("기존 역할, 카테고리 및 포럼 보존", async (t) => {
  const f = await fixture(t);
  f.channels.push({ id: id(), type: 4, name: "기존" });
  await f.act(command("일괄", "기존,운영진"));
  await until(async () => !!(await f.rows())[0]?.error && (await f.idle()));
  await f.cron();
  const rows = await f.rows();
  assert.match(rows[0].error, /동일한 카테고리/);
  assert.match(rows[1].error, /동일한 역할/);
  assert.equal(f.calls.filter((c) => c.method !== "GET" && !c.path.includes("webhooks")).length, 0);
});
test("짧은 429는 같은 실행에서 기다린 뒤 재개하고 참여판 분리와 복구 지원", async (t) => {
  const f = await fixture(t);
  f.faults.set("회의실", 429);
  await f.act(command("일괄", "가,나,다,라,마,바"));
  await f.settled();
  const attempts = f.calls.filter((c) => c.body?.name === "회의실");
  assert.equal(attempts.length, 7);
  assert.ok(attempts[1].at - attempts[0].at >= 20);
  assert.equal(f.roles.length, 7);
  assert.equal(f.channels.length, 32);
  assert.deepEqual(
    [...f.boards.values()].map((b) => b.components.length),
    [5, 1],
  );
  const [first, second] = f.boards.keys();
  const last = (await f.rows()).find((r) => r.slot === 5);
  assert.match(await f.act(click(first, last.id)), /현재 참여판/);
  assert.match(await f.act(click(second, last.id)), /참여했어요/);
  f.boards.delete(first);
  await f.act(command("갱신"));
  await until(async () => f.boards.size === 2 && (await f.idle()));
  await f.cron();
  assert.ok(!f.boards.has(first));
  assert.ok(f.boards.has(second));
  assert.equal(f.boards.size, 2);
});

test("중단된 팀의 채널 공개 설정이 바뀌면 참여판 게시 중지", async (t) => {
  const f = await fixture(t);
  f.faults.set("회의인증", 403);
  await f.act(command("생성", "보안"));
  await f.settled();
  const [partial] = await f.rows();
  const chat = f.channels.find((c) => c.id === partial.chat);
  chat.permission_overwrites[0].deny = "0";
  await f.act(command("생성", "보안"));
  await f.settled();
  const [blocked] = await f.rows();
  assert.match(blocked.error, /접근 권한/);
  assert.equal(blocked.slot, null);
  assert.equal(f.boards.size, 0);
  assert.equal(chat.permission_overwrites[0].deny, "0");
});
test("동시 생성과 중복 이름 요청에도 한 팀만 게시", async (t) => {
  const f = await fixture(t);
  await Promise.all([f.send(command("생성", "ABC")), f.send(command("생성", "abc"))]);
  await until(() => f.feedback.length === 2 && f.boards.size === 1);
  await f.settled();
  assert.equal((await f.rows()).length, 1);
  assert.equal(f.roles.length, 2);
  assert.equal(f.channels.length, 7);
  assert.equal(f.boards.size, 1);
});

test("팀 역할의 이름·권한이 달라져도 본인은 탈퇴할 수 있고 재참여는 차단", async (t) => {
  const f = await fixture(t);
  await f.act(command("생성", "개발"));
  await f.settled();
  const [team] = await f.rows();
  const [message] = f.boards.keys();
  const role = f.roles.find((r) => r.id === team.role);
  await f.act(click(message, team.id));
  assert.ok(f.assigned.has(team.role));

  role.name = "개발팀";
  role.permissions = "8";
  assert.match(await f.act(click(id(), team.id, "leave")), /현재 참여판/);
  assert.ok(f.assigned.has(team.role));
  const before = f.calls.length;
  assert.match(await f.act(click(message, team.id, "leave")), /탈퇴했어요/);
  assert.ok(!f.assigned.has(team.role));
  assert.deepEqual(
    f.calls
      .slice(before)
      .filter((c) => !c.path.startsWith("/webhooks/"))
      .map((c) => c.method),
    ["DELETE"],
  );
  assert.match(await f.act(click(message, team.id)), /역할이 변경/);
  assert.ok(!f.assigned.has(team.role));
});

test("20팀 생성은 최초 실행과 Cron 두 번에 완료하고 실행별 요청 한도를 지킨다", async (t) => {
  const f = await fixture(t);
  const names = Array.from({ length: 20 }, (_, i) => "팀" + (i + 1));
  await f.act(command("일괄", names.join(",")));
  await until(async () => f.boards.size === 2 && (await f.idle()));
  let start = 0;
  for (const expected of [7, 14, 20]) {
    if (start) await f.cron();
    assert.equal((await f.rows()).filter((r) => r.slot !== null).length, expected);
    const calls = f.calls.slice(start);
    assert.ok(calls.length <= 50);
    assert.equal(calls.filter((c) => c.method === "GET").length, 2);
    assert.equal(
      calls.filter((c) => c.path.includes("/messages") && !c.path.startsWith("/webhooks/")).length,
      2,
    );
    start = f.calls.length;
  }
  assert.deepEqual(
    [...f.boards.values()].map((b) => b.components.length),
    [5, 5, 5, 5],
  );
  // Cron을 실제 1분 간격보다 빠르게 호출해도 1초 안에 51번째 요청을 보내지 않는다.
  const botCalls = f.calls.filter((c) => !c.path.startsWith("/webhooks/"));
  for (let i = 50; i < botCalls.length; i++) {
    const elapsed = botCalls[i].at - botCalls[i - 50].at;
    assert.ok(elapsed >= 1000, `요청 51건의 간격 ${elapsed}ms (마지막 요청 ${i + 1})`);
  }
  assert.equal(f.roles.length, 21);
  assert.equal(f.channels.length, 102);
  assert.ok((await f.rows()).every((r) => r.error === null));
});

test("성공 응답의 남은 한도와 초 단위 Reset-After를 다음 채널 생성 전에 반영", async (t) => {
  const f = await fixture(t, ({ body }) =>
    body?.type === 4
      ? {
          headers: {
            "X-RateLimit-Bucket": "channels",
            "X-RateLimit-Remaining": "0",
            "X-RateLimit-Reset-After": "0.075",
          },
        }
      : undefined,
  );
  await f.act(command("생성", "한국어"));
  await f.settled();
  const channels = f.calls.filter((c) => c.method === "POST" && c.path.endsWith("/channels"));
  assert.equal(channels.length, 5);
  assert.ok(channels[1].at - channels[0].at >= 75);
});

test("429에서 Retry-After가 본문의 대기보다 길면 더 기다리고 같은 단계만 재시도", async (t) => {
  let once = true;
  const f = await fixture(t, ({ body }) => {
    if (once && body?.name === "개인인증") {
      once = false;
      return {
        status: 429,
        body: { retry_after: 0.01 },
        headers: { "Retry-After": "0.08", "X-RateLimit-Remaining": "1" },
      };
    }
  });
  await f.act(command("생성", "연구"));
  await f.settled();
  const attempts = f.calls.filter((c) => c.body?.name === "개인인증");
  assert.equal(attempts.length, 2);
  assert.ok(attempts[1].at - attempts[0].at >= 80);
  assert.equal(f.channels.length, 7);
});

test("전역 429는 다른 경로와 다음 Cron까지 막고 만료 후 동시 실행에도 중복 생성하지 않는다", async (t) => {
  let once = true;
  const f = await fixture(t, ({ body }) => {
    if (once && body?.name === "나") {
      once = false;
      return { status: 429, body: { retry_after: 600, global: true } };
    }
  });
  await f.act(command("일괄", "가,나,다"));
  await until(async () => !!(await f.rows())[1]?.retry_at && (await f.idle()));
  assert.equal(f.boards.size, 0);
  const count = f.calls.length;
  await f.cron();
  assert.equal(f.calls.length, count);
  assert.equal(f.roles.length, 2);
  const global = await f.db
    .prepare("SELECT until_ms FROM discord_limits WHERE route='global'")
    .first();
  assert.ok(global.until_ms >= f.calls.at(-1).at + 600000);
  await f.db.batch(
    [
      "UPDATE discord_limits SET until_ms=0",
      "UPDATE teams SET retry_at=0",
      "UPDATE panels SET retry_at=0",
    ].map((sql) => f.db.prepare(sql)),
  );
  await Promise.all([f.cron(), f.cron()]);
  await f.settled();
  assert.equal(f.roles.length, 4);
  assert.equal(f.channels.length, 17);
  assert.equal(f.boards.size, 1);
  assert.equal([...f.boards.values()][0].components.length, 3);
});

test("같은 버킷을 쓰는 서로 다른 경로도 한도가 회복되기 전에는 호출하지 않는다", async (t) => {
  const f = await fixture(t, ({ method, path, body }) => {
    if (method !== "POST" || !path.startsWith("/guilds/")) return;
    const exhausted = body.name === "회의실";
    return {
      headers: {
        "X-RateLimit-Bucket": "shared",
        "X-RateLimit-Remaining": exhausted ? "0" : "3",
        "X-RateLimit-Reset-After": "0.08",
      },
    };
  });
  await f.act(command("일괄", "기획,개발"));
  await f.settled();
  const lastChannel = f.calls.find((c) => c.body?.name === "회의실");
  const nextRole = f.calls.find((c) => c.body?.name === "개발" && c.path.endsWith("/roles"));
  assert.ok(nextRole.at - lastChannel.at >= 80);
  assert.equal(f.boards.size, 1);
});

test("긴 경로 제한은 이미 완성된 팀을 게시하고 다음 실행에서 저장한 채널부터 재개", async (t) => {
  let attempts = 0;
  const f = await fixture(t, ({ body }) => {
    if (body?.name === "개인인증" && ++attempts === 2)
      return { status: 429, headers: { "Retry-After": "500", "X-RateLimit-Scope": "shared" } };
  });
  await f.act(command("일괄", "기획,개발"));
  await until(async () => f.boards.size === 1 && (await f.idle()));
  const [, partial] = await f.rows();
  assert.ok(partial.meeting);
  assert.equal(partial.personal, null);
  assert.ok(partial.retry_at > Date.now());
  assert.equal([...f.boards.values()][0].components.length, 1);
  await f.db.batch([
    f.db.prepare("UPDATE teams SET retry_at=0"),
    f.db.prepare("UPDATE discord_limits SET until_ms=0"),
  ]);
  await f.cron();
  await f.settled();
  const [, done] = await f.rows();
  assert.equal(done.meeting, partial.meeting);
  assert.equal(f.channels.length, 12);
  assert.equal([...f.boards.values()][0].components.length, 2);
});

test("오래 걸린 마지막 요청은 응답이 온 뒤 1초까지 전역 한도에 포함", async (t) => {
  let responded = 0;
  const f = await fixture(t, async ({ path, method }) => {
    if (method === "POST" && path.endsWith("/messages")) {
      await sleep(80);
      responded = Date.now();
    }
  });
  await f.act(command("생성", "지연"));
  await f.settled();
  assert.ok(responded);
  const slot = await f.db
    .prepare("SELECT expires FROM discord_window ORDER BY rowid DESC LIMIT 1")
    .first();
  assert.ok(slot.expires >= responded + 1000);
  assert.ok(slot.expires <= Date.now() + 1010);
});

for (const [field, target] of [
  ["role", "개발"],
  ["meeting", "회의인증"],
]) {
  test(`한도 저장 실패 시 ${target} 생성 ID를 보존하고 다음 Cron에서 중복 없이 재개`, async (t) => {
    const f = await fixture(t, ({ method, body }) => {
      if (method === "POST" && body.name === target)
        return { headers: { "X-RateLimit-Bucket": "fail-record" } };
    });
    await f.db
      .prepare(
        `
      CREATE TRIGGER fail_limit BEFORE INSERT ON discord_limits
      WHEN NEW.bucket LIKE '%:fail-record'
      BEGIN SELECT RAISE(ABORT, 'simulated limit write failure'); END
    `,
      )
      .run();

    await f.act(command("일괄", "개발,기획"));
    const resources = field === "role" ? f.roles : f.channels;
    await until(async () => resources.some((r) => r.name === target) && (await f.idle()));
    const created = resources.find((r) => r.name === target);
    const [partial, pending] = await f.rows();
    assert.equal(partial[field], created.id);
    assert.equal(partial.error, null);
    assert.equal(partial.slot, null);
    assert.equal(pending.role, null);
    assert.equal(f.calls.at(-1).body.name, target);
    assert.ok(f.calls.at(-1).path.endsWith(field === "role" ? "/roles" : "/channels"));
    assert.equal(f.boards.size, 0);

    await f.db.prepare("DROP TRIGGER fail_limit").run();
    await f.cron();
    await f.settled();
    const [done, next] = await f.rows();
    assert.equal(done[field], created.id);
    assert.deepEqual([done.slot, next.slot], [0, 1]);
    assert.equal(f.roles.length, 3);
    assert.equal(f.channels.length, 12);
    assert.equal(f.boards.size, 1);
  });
}

test("참여판 생성 후 전역 한도 기록이 실패해도 메시지 ID를 보존한다", async (t) => {
  const f = await fixture(t, async ({ method, path }) => {
    if (method === "POST" && path.endsWith("/messages")) {
      await f.db
        .prepare(
          `
        CREATE TRIGGER fail_window BEFORE UPDATE ON discord_window
        BEGIN SELECT RAISE(ABORT, 'simulated window update failure'); END
      `,
        )
        .run();
    }
  });
  await f.act(command("생성", "기획"));
  await until(async () => f.boards.size === 1 && (await f.idle()));
  const panel = await f.db.prepare("SELECT message, dirty, error FROM panels").first();
  assert.equal(panel.message, [...f.boards.keys()][0]);
  assert.equal(panel.dirty, 0);
  assert.equal(panel.error, null);
  await f.db.prepare("DROP TRIGGER fail_window").run();
  await f.cron();
  assert.equal(f.boards.size, 1);
});
