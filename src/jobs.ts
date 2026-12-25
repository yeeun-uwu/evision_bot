import { BatchPaused, Discord, DiscordError, type Env } from "./discord.ts";
import { guildSnapshot, provision, SetupError, type Team } from "./teams.ts";

const waiting =
  "SELECT * FROM teams WHERE guild=? AND slot IS NULL AND error IS NULL AND retry_at<=? ORDER BY id LIMIT 20";
async function failure(env: Env, team: Team, e: unknown) {
  const rate = e instanceof DiscordError && e.status === 429;
  const reason = rate
    ? null
    : e instanceof SetupError || e instanceof DiscordError
      ? e.message
      : "연결 또는 저장 실패 · 생성 기록 확인 필요";
  const retry = rate ? Date.now() + e.retry : 0;
  await env.DB.prepare("UPDATE teams SET error=?,retry_at=? WHERE guild=? AND id=?")
    .bind(reason, retry, env.GUILD_ID, team.id)
    .run();
}

// 요청과 Cron이 겹쳐도 한 실행만 팀을 만든다.
export async function drain(api: Discord) {
  const env = api.env;
  const { DB, GUILD_ID: guildId } = env;
  const owner = crypto.randomUUID();
  const now = Date.now();
  const pending = () => DB.prepare(waiting).bind(guildId, Date.now());
  if (!(await pending().first())) return;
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
    const { results: teams } = await pending().all<Team>();
    let snapshot;
    for (const team of teams) {
      // 역할 1개와 채널 5개를 생성할 요청이 남았는지 확인한다.
      if (api.requestsLeft < 6) break;
      try {
        snapshot ??= await guildSnapshot(api);
        await provision(api, team, snapshot);
      } catch (e) {
        if (e instanceof BatchPaused) break;
        await failure(env, team, e);
        if (!snapshot || (e instanceof DiscordError && [401, 403, 429].includes(e.status))) break;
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
  const complete = results.filter((t) => t.slot !== null).length;
  const failed = results.filter((t) => t.error).length;
  const rows = [
    `완료 ${complete} · 대기/진행 ${results.length - complete - failed} · 확인 필요 ${failed}`,
    ...results.map(
      (t) => t.name + " · " + (t.error ?? (t.slot === null ? "생성 대기/진행" : "완료")),
    ),
  ];
  const text = rows.join("\n");
  return text.length > 1900 ? text.slice(0, 1900) + "\n… 일부 생략" : text;
}
