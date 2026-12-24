import { Discord, DiscordError, type Env } from "./discord.ts";
import { provision, SetupError, type Panel, type Team } from "./teams.ts";
import { publish } from "./panels.ts";

const waiting =
  "SELECT * FROM teams WHERE guild=? AND slot IS NULL AND error IS NULL AND retry_at<=? ORDER BY id LIMIT 1";
const dirty =
  "SELECT * FROM panels WHERE guild=? AND dirty=1 AND error IS NULL AND retry_at<=? ORDER BY page LIMIT 1";

async function failure(env: Env, task: Team | Panel, e: unknown) {
  const rate = e instanceof DiscordError && e.status === 429;
  const reason = rate
    ? null
    : e instanceof SetupError || e instanceof DiscordError
      ? e.message
      : "연결 또는 저장 실패 · 생성 기록 확인 필요";
  const retry = rate ? Date.now() + e.retry : 0;
  const sql =
    "page" in task
      ? "UPDATE panels SET error=?,retry_at=? WHERE guild=? AND page=?"
      : "UPDATE teams SET error=?,retry_at=? WHERE guild=? AND id=?";
  await env.DB.prepare(sql)
    .bind(reason, retry, env.GUILD_ID, "page" in task ? task.page : task.id)
    .run();
}

// 한 번에 팀 하나와 참여판 하나를 처리한다. 중단된 작업은 잠금 만료 후 Cron이 이어받는다.
export async function drain(api: Discord) {
  const env = api.env;
  const { DB, GUILD_ID: guildId } = env;
  const owner = crypto.randomUUID();
  const now = Date.now();
  const pending = () => DB.prepare(waiting).bind(guildId, now).first<Team>();
  const board = () => DB.prepare(dirty).bind(guildId, now).first<Panel>();
  if (!(await pending()) && !(await board())) return;
  const lock = await DB.prepare(
    `
      INSERT INTO leases (guild, owner, expires) VALUES (?, ?, ?)
      ON CONFLICT (guild) DO UPDATE SET owner = excluded.owner, expires = excluded.expires
      WHERE leases.expires <= ?
    `,
  )
    .bind(guildId, owner, now + 120000, now)
    .run();
  if (!lock.meta.changes) return;
  try {
    const team = await pending();
    if (team) {
      try {
        await provision(api, team);
      } catch (e) {
        await failure(env, team, e);
      }
    }
    const panel = await board();
    if (panel) {
      try {
        await publish(api, panel);
      } catch (e) {
        await failure(env, panel, e);
      }
    }
  } finally {
    await DB.prepare("DELETE FROM leases WHERE guild=? AND owner=?").bind(guildId, owner).run();
  }
}

export async function status(env: Env) {
  const { DB, GUILD_ID: guildId } = env;
  const { results } = await DB.prepare(
    "SELECT name,slot,error FROM teams WHERE guild=? ORDER BY error IS NULL,id",
  )
    .bind(guildId)
    .all<Team>();
  const { results: panels } = await DB.prepare(
    "SELECT page,error FROM panels WHERE guild=? AND dirty=1",
  )
    .bind(guildId)
    .all<Panel>();
  const complete = results.filter((t) => t.slot !== null).length;
  const failed = results.filter((t) => t.error).length;
  const rows = [
    `완료 ${complete} · 대기/진행 ${results.length - complete - failed} · 확인 필요 ${failed}`,
    ...panels.map((p) => "참여판 " + (p.page + 1) + " · " + (p.error ?? "갱신 대기")),
    ...results.map(
      (t) => t.name + " · " + (t.error ?? (t.slot === null ? "생성 대기/진행" : "완료")),
    ),
  ];
  const text = rows.join("\n");
  return text.length > 1900 ? text.slice(0, 1900) + "\n… 일부 생략" : text;
}
