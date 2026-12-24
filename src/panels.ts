import { Discord, DiscordError, safeRole, validId, type Role } from "./discord.ts";
import { pageSize, SetupError, type Panel, type Team } from "./teams.ts";

export async function publish(api: Discord, panel: Panel) {
  const { DB, GUILD_ID: guildId, PANEL_CHANNEL_ID: channelId } = api.env;
  if (panel.channel !== channelId) throw new SetupError("공용 채널 설정 변경 확인 필요");
  const start = panel.page * pageSize;
  const { results } = await DB.prepare(
    "SELECT id,name FROM teams WHERE guild=? AND slot>=? AND slot<? ORDER BY slot",
  )
    .bind(guildId, start, start + pageSize)
    .all<Team>();
  const data = {
    content:
      "**팀 선택 · " +
      (panel.page + 1) +
      "**\n여러 팀에 동시에 참여할 수 있어요. 탈퇴하면 해당 팀 채널이 보이지 않아요.",
    allowed_mentions: { parse: [] },
    components: results.map((t) => ({
      type: 1,
      components: [
        {
          type: 2,
          style: 3,
          label: t.name + " 참여",
          custom_id: "team:join:" + t.id,
        },
        {
          type: 2,
          style: 2,
          label: t.name + " 탈퇴",
          custom_id: "team:leave:" + t.id,
        },
      ],
    })),
  };
  const path = "/channels/" + channelId + "/messages";
  let id = panel.message;
  if (id) {
    try {
      await api.request("PATCH", path + "/" + id, data);
    } catch (e) {
      if (e instanceof DiscordError && e.code === 10008) id = null;
      else throw e;
    }
  }
  if (!id) {
    const msg = await api.request<{ id: string }>("POST", path, {
      ...data,
      nonce: "ev-" + guildId + "-" + panel.page,
      enforce_nonce: true,
    });
    id = msg.id;
    if (!validId(id)) throw new SetupError("공용 메시지 ID 확인 필요");
  }
  await DB.prepare("UPDATE panels SET message=?,dirty=0,error=NULL WHERE guild=? AND page=?")
    .bind(id, guildId, panel.page)
    .run();
}

export async function membership(
  api: Discord,
  id: number,
  user: string,
  message: string,
  join: boolean,
) {
  const env = api.env;
  const team = await env.DB.prepare(
    `
      SELECT t.* FROM teams t
      JOIN panels p ON t.guild = p.guild AND CAST(t.slot / ? AS INTEGER) = p.page
      WHERE t.guild = ? AND t.id = ? AND p.channel = ? AND p.message = ?
    `,
  )
    .bind(pageSize, env.GUILD_ID, id, env.PANEL_CHANNEL_ID, message)
    .first<Team>();
  if (
    !team ||
    !validId(team.role) ||
    team.staff !== env.STAFF_ROLE_ID ||
    team.role === env.GUILD_ID ||
    team.role === env.STAFF_ROLE_ID
  ) {
    return "현재 참여판에서 다시 선택해 주세요.";
  }
  // 참여할 때만 역할의 현재 권한을 검사한다. 탈퇴는 본인의 저장된 팀 역할만 제거한다.
  if (join) {
    const role = (await api.guild<Role[]>("/roles")).find((r) => r.id === team.role);
    if (!safeRole(env, role, team.name))
      return "팀 역할이 변경됐어요. 운영진에게 확인을 요청해 주세요.";
  }
  await api.request(
    join ? "PUT" : "DELETE",
    `/guilds/${env.GUILD_ID}/members/${user}/roles/${team.role}`,
  );
  return team.name + (join ? " 팀에 참여했어요. <#" + team.chat + ">" : " 팀에서 탈퇴했어요.");
}
