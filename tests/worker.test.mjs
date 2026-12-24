import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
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
test("429 대기 후 동시 Cron 재개, 여섯 번째 팀 분리와 참여판 복구", async (t) => {
  const f = await fixture(t);
  f.faults.set("회의실", 429);
  await f.act(command("일괄", "가,나,다,라,마,바"));
  await until(async () => !!(await f.rows())[0]?.retry_at && (await f.idle()));
  await sleep(40);
  await Promise.all([f.cron(), f.cron()]);
  for (let k = 0; k < 5; k++) await f.cron();
  await f.settled();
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
