import {
  Discord,
  overwrites,
  safeRole,
  validId,
  type Role,
  type Channel,
  type Env,
} from "./discord.ts";

const children = [
  ["chat", "팀-채팅", 0],
  ["meeting", "회의인증", 0],
  ["personal", "개인인증", 0],
  ["voice", "회의실", 2],
] as const;
type Resource = "role" | "category" | (typeof children)[number][0];
export type Team = {
  id: number;
  name: string;
  staff: string;
  slot: number | null;
  error: string | null;
} & Record<Resource, string | null>;
export type Panel = {
  page: number;
  message: string | null;
  channel: string;
  error: string | null;
};
export const pageSize = 5;
const key = (name: string) => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
export class SetupError extends Error {}

export function parseNames(raw: string, batch: boolean) {
  const names = raw
    .normalize("NFKC")
    .split(",")
    .map((n) => n.trim().replace(/\s+/g, " "));
  if (
    names.length > (batch ? 20 : 1) ||
    names.some((n) => !/^[\p{L}\p{N}][\p{L}\p{N}\p{M} _-]{0,29}$/u.test(n))
  )
    return null;
  return [...new Map(names.map((n) => [key(n), n])).values()];
}

export async function enqueue(env: Env, names: string[]) {
  // 동일한 이름의 실패 건만 재개한다. 저장된 ID와 소유권은 유지한다.
  const insert = env.DB.prepare(`
    INSERT INTO teams (guild, name, name_key, staff) VALUES (?, ?, ?, ?)
    ON CONFLICT (guild, name_key) DO UPDATE SET error = NULL, retry_at = 0
    WHERE teams.slot IS NULL AND teams.error IS NOT NULL
  `);
  const results = await env.DB.batch(
    names.map((n) => insert.bind(env.GUILD_ID, n, key(n), env.STAFF_ROLE_ID)),
  );
  return results.reduce((sum, r) => sum + r.meta.changes, 0);
}

export async function guildSnapshot(api: Discord) {
  const roles = await api.guild<Role[]>("/roles");
  const channels = await api.guild<Channel[]>("/channels");
  return { roles, channels };
}

export async function provision(
  api: Discord,
  team: Team,
  snapshot: { roles: Role[]; channels: Channel[] },
) {
  const env = api.env;
  if (team.staff !== env.STAFF_ROLE_ID) throw new SetupError("운영진 역할 설정 변경 확인 필요");
  const { roles, channels } = snapshot;
  if (!roles.some((r) => r.id === team.staff && !r.managed))
    throw new SetupError("운영진 역할 확인 필요");
  if (!channels.some((c) => c.id === env.PANEL_CHANNEL_ID && c.type === 0))
    throw new SetupError("공용 일반 텍스트 채널 확인 필요");

  // 생성 직후 ID를 기록한다. 이름만 같은 기존 리소스는 가져오지 않는다.
  async function remember(field: Resource, id: string) {
    if (!validId(id)) throw new SetupError("생성 ID 확인 필요");
    const saved = await env.DB.prepare(
      "UPDATE teams SET " + field + "=? WHERE id=? AND " + field + " IS NULL",
    )
      .bind(id, team.id)
      .run();
    if (saved.meta.changes !== 1) throw new SetupError("생성 기록 확인 필요");
    team[field] = id;
    return id;
  }
  const category = channels.find((c) => c.id === team.category);
  if (team.category) {
    if (!category || category.type !== 4 || category.name !== team.name)
      throw new SetupError("카테고리 변경 확인 필요");
  } else if (channels.some((c) => c.type === 4 && key(c.name) === key(team.name)))
    throw new SetupError("동일한 카테고리 이름");
  let role = roles.find((r) => r.id === team.role);
  if (!team.role) {
    if (roles.some((r) => key(r.name) === key(team.name))) throw new SetupError("동일한 역할 이름");
    role = await api.guild<Role>("/roles", {
      name: team.name,
      permissions: "0",
      mentionable: false,
      hoist: false,
    });
    roles.push(role);
    await remember("role", role.id);
  }
  if (!safeRole(env, role, team.name)) throw new SetupError("팀 역할 변경 확인 필요");
  const permission_overwrites = overwrites(env, team.role!);
  function verifyChannel(channel: Channel, name: string, type: number, parent?: string) {
    const actual = channel.permission_overwrites;
    if (
      channel.name !== name ||
      channel.type !== type ||
      (parent && channel.parent_id !== parent) ||
      actual?.length !== permission_overwrites.length ||
      !permission_overwrites.every((want) =>
        actual.some(
          (value) =>
            value.id === want.id &&
            value.type === want.type &&
            value.allow === want.allow &&
            value.deny === want.deny,
        ),
      )
    ) {
      throw new SetupError(name + " 채널과 접근 권한 확인 필요");
    }
  }
  if (category) verifyChannel(category, team.name, 4);
  async function create(field: Resource, name: string, type: number, parent_id?: string) {
    const channel = await api.guild<Channel>("/channels", {
      name,
      type,
      parent_id,
      permission_overwrites,
    });
    channels.push(channel);
    await remember(field, channel.id);
    verifyChannel(channel, name, type, parent_id);
    return channel.id;
  }
  const parent = team.category ?? (await create("category", team.name, 4));
  for (const [field, name, type] of children) {
    if (team[field]) {
      const saved = channels.find((c) => c.id === team[field]);
      if (!saved) throw new SetupError(name + " 누락 확인 필요");
      verifyChannel(saved, name, type, parent);
      continue;
    }
    if (channels.some((c) => c.parent_id === parent && c.name === name))
      throw new SetupError(name + " 중복 확인 필요");
    await create(field, name, type, parent);
  }
  const { DB, GUILD_ID: guildId, PANEL_CHANNEL_ID: channelId } = env;
  await DB.batch([
    DB.prepare(
      `
      UPDATE teams
      SET slot = (SELECT COALESCE(MAX(slot), -1) + 1 FROM teams WHERE guild = ?)
      WHERE id = ? AND slot IS NULL
    `,
    ).bind(guildId, team.id),
    DB.prepare(
      `
      INSERT INTO panels (guild, page, channel)
      SELECT guild, CAST(slot / ? AS INTEGER), ? FROM teams WHERE id = ?
      ON CONFLICT (guild, page) DO UPDATE SET dirty = 1, error = NULL
    `,
    ).bind(pageSize, channelId, team.id),
  ]);
}
