import { Discord, DiscordError, validId, verify, type Env, type Interaction } from "./discord.ts";
import { enqueue, parseNames } from "./teams.ts";
import { membership } from "./panels.ts";
import { drain, status } from "./jobs.ts";

const reply = (content: string) =>
  Response.json({
    type: 4,
    data: { content, flags: 64, allowed_mentions: { parse: [] } },
  });
const configured = (env: Env) =>
  [env.GUILD_ID, env.STAFF_ROLE_ID, env.PANEL_CHANNEL_ID, env.DISCORD_APPLICATION_ID].every(
    validId,
  ) &&
  env.GUILD_ID !== env.STAFF_ROLE_ID &&
  !!env.DISCORD_BOT_TOKEN &&
  !!env.DB;

async function processAction(
  api: Discord,
  i: Interaction,
  run: () => Promise<string>,
  start: boolean,
) {
  const { DB } = api.env;
  let content: string;
  try {
    const now = Date.now();
    // 서명 유효 시간과 시계 오차를 포함해 같은 요청의 중복 실행을 차단한다.
    const [, record] = await DB.batch([
      DB.prepare("DELETE FROM interactions WHERE created<?").bind(now - 660000),
      DB.prepare("INSERT OR IGNORE INTO interactions VALUES (?,?)").bind(i.id, now),
    ]);
    if (!record?.meta.changes) return;
    content = await run();
  } catch (e) {
    content =
      e instanceof DiscordError && e.status === 429
        ? "Discord 요청이 많아요. " + Math.ceil(e.retry / 1000) + "초 후 다시 시도해 주세요."
        : e instanceof DiscordError
          ? e.message + " · 봇 권한과 역할 순서를 확인한 다음 다시 시도해 주세요."
          : "요청을 완료하지 못했어요. 운영진에게 확인을 요청해 주세요.";
    start = false;
  }
  await api.feedback(i, content);
  if (start) await drain(api);
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext) {
    if (new URL(req.url).pathname !== "/interactions" || req.method !== "POST")
      return new Response("Not Found", { status: 404 });
    const body = await req.text();
    if (!(await verify(req, env.DISCORD_PUBLIC_KEY, body)))
      return new Response("Unauthorized", { status: 401 });
    let i: Interaction;
    try {
      i = JSON.parse(body);
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }
    if (i.type === 1) return Response.json({ type: 1 });
    if (
      !configured(env) ||
      i.application_id !== env.DISCORD_APPLICATION_ID ||
      i.guild_id !== env.GUILD_ID ||
      !validId(i.id) ||
      !validId(i.member?.user?.id) ||
      i.member?.user.bot ||
      !i.token
    )
      return reply("설정된 서버에서만 사용할 수 있어요.");
    const api = new Discord(env);
    const defer = (run: () => Promise<string>, start = false) => {
      ctx.waitUntil(processAction(api, i, run, start));
      return Response.json({ type: 5, data: { flags: 64 } });
    };
    if (i.type === 3) {
      const match = /^team:(join|leave):([1-9]\d{0,9})$/.exec(i.data?.custom_id ?? "");
      const user = i.member.user.id,
        message = i.message?.id;
      if (!match || !validId(message) || i.channel_id !== env.PANEL_CHANNEL_ID)
        return reply("공용 팀 참여판을 이용해 주세요.");
      return defer(() => membership(api, Number(match[2]), user, message, match[1] === "join"));
    }
    if (i.type !== 2 || i.data?.name !== "팀") return reply("지원하지 않는 요청이에요.");
    const bits = i.member.permissions ?? "0";
    const admin = /^\d+$/.test(bits) && (BigInt(bits) & 8n) !== 0n;
    if (!admin && !i.member.roles?.includes(env.STAFF_ROLE_ID))
      return reply("관리자와 운영진만 사용할 수 있어요.");
    const sub = i.data.options?.[0];
    switch (sub?.name) {
      case "현황":
        return defer(() => status(env));
      case "갱신":
        return defer(async () => {
          const result = await env.DB.prepare(
            "UPDATE panels SET dirty=1,error=NULL,retry_at=0 WHERE guild=?",
          )
            .bind(env.GUILD_ID)
            .run();
          return result.meta.changes
            ? "공용 참여판 갱신을 요청했어요. /팀 현황에서 확인해 주세요."
            : "완성된 팀이 없어요.";
        }, true);
      case "생성":
      case "일괄": {
        const raw = sub.options?.find((o) => o.name === "이름")?.value;
        const names = typeof raw === "string" ? parseNames(raw, sub.name === "일괄") : null;
        if (!names)
          return reply(
            "팀 이름은 글자나 숫자로 시작하는 1~30자예요. 공백, 밑줄, 붙임표를 쓸 수 있어요. 일괄 생성은 쉼표로 최대 20개까지 구분해 주세요.",
          );
        return defer(async () => {
          const count = await enqueue(env, names);
          return `생성 또는 재시도 ${count}팀 · 기존/진행 중 ${names.length - count}팀. /팀 현황에서 결과를 확인해 주세요.`;
        }, true);
      }
      default:
        return reply("팀 명령을 다시 선택해 주세요.");
    }
  },
  async scheduled(_event: ScheduledController, env: Env) {
    if (configured(env)) await drain(new Discord(env, true));
  },
} satisfies ExportedHandler<Env>;
