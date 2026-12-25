import { reserveRequest, recordLimit, routeKey } from "./limits.ts";

export interface Env {
  DB: D1Database;
  DISCORD_APPLICATION_ID: string;
  DISCORD_PUBLIC_KEY: string;
  DISCORD_BOT_TOKEN: string;
  GUILD_ID: string;
  STAFF_ROLE_ID: string;
}

export interface Interaction {
  id: string;
  application_id: string;
  type: number;
  token: string;
  guild_id?: string;
  member?: {
    permissions?: string;
    roles: string[];
    user: { id: string; bot?: boolean };
  };
  data?: {
    name?: string;
    resolved?: {
      users?: Record<string, { id: string; bot?: boolean }>;
      members?: Record<string, { roles: string[] }>;
    };
    options?: { name: string; options?: { name: string; type?: number; value: string }[] }[];
  };
}

export const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[1-9]\d{16,19}$/.test(id);
const fromHex = (value: string) => Uint8Array.from(value.match(/../g)!, (s) => parseInt(s, 16));

export async function verify(req: Request, key: string, body: string) {
  const ts = req.headers.get("x-signature-timestamp") ?? "";
  const signature = req.headers.get("x-signature-ed25519") ?? "";
  if (
    !/^\d{10}$/.test(ts) ||
    Math.abs(Date.now() / 1000 - Number(ts)) > 300 ||
    !/^[a-f0-9]{128}$/i.test(signature) ||
    !/^[a-f0-9]{64}$/i.test(key)
  )
    return false;
  const pub = await crypto.subtle.importKey("raw", fromHex(key), "Ed25519", false, ["verify"]);
  return crypto.subtle.verify(
    "Ed25519",
    pub,
    fromHex(signature),
    new TextEncoder().encode(ts + body),
  );
}

export class DiscordError extends Error {
  status: number;
  retry: number;
  code?: number;
  constructor(status: number, code?: number, retry = 0) {
    super("Discord HTTP " + status + (code ? " (" + code + ")" : ""));
    this.status = status;
    this.retry = retry;
    this.code = code;
  }
}

// Worker 실행 한도에 닿기 전에 멈추면 저장된 단계부터 다음 Cron이 이어받는다.
export class BatchPaused extends Error {}

export class Discord {
  env: Env;
  requestsLeft = 50;
  deadline: number;

  constructor(env: Env, scheduled = false) {
    this.env = env;
    // HTTP waitUntil 30초, Cron은 120초 잠금 만료 전에 종료한다.
    this.deadline = Date.now() + (scheduled ? 105_000 : 27_000);
  }

  async request<T = void>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const webhook = path.startsWith("/webhooks/");
    if (!webhook) headers.Authorization = "Bot " + this.env.DISCORD_BOT_TOKEN;
    const route = webhook ? null : routeKey(method, path);

    for (let attempt = 0; ;) {
      if (this.requestsLeft === 0 || Date.now() + 6000 > this.deadline) throw new BatchPaused();
      const limit = route ? await reserveRequest(this.env.DB, route) : null;
      const delay = limit?.wait ?? 0;
      if (delay > 0) {
        if (Date.now() + delay + 6000 > this.deadline)
          throw new DiscordError(429, undefined, delay);
        await new Promise((resolve) => setTimeout(resolve, delay));
        continue;
      }

      if (limit && Date.now() + 7000 >= limit.expires) throw new BatchPaused();
      this.requestsLeft--;
      let res: Response;
      try {
        res = await fetch("https://discord.com/api/v10" + path, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "manual",
          signal: AbortSignal.timeout(6000),
        });
      } catch {
        throw new Error("Discord 연결 실패");
      }
      const error = res.ok
        ? undefined
        : await res
            .json<{ code?: number; retry_after?: number; global?: boolean }>()
            .catch(() => undefined);
      let retry = 0;
      if (route && limit) {
        try {
          retry = await recordLimit(this.env.DB, route, limit, res, error);
        } catch (cause) {
          if (!res.ok || method !== "POST") throw cause;
          // 이미 생성된 ID는 호출자가 저장할 수 있게 반환하고, 이번 실행의 후속 요청은 막는다.
          this.requestsLeft = 0;
          console.warn("Discord 생성 후 한도 기록 실패로 배치 중단", route);
        }
      }
      if (res.status === 429 && route && attempt++ < 2) continue;
      if (!res.ok) throw new DiscordError(res.status, error?.code, retry);
      return (res.status === 204 ? undefined : await res.json()) as T;
    }
  }

  guild<T>(path: string, body?: unknown) {
    return this.request<T>(
      body === undefined ? "GET" : "POST",
      "/guilds/" + this.env.GUILD_ID + path,
      body,
    );
  }

  async feedback(i: Interaction, content: string) {
    try {
      await this.request(
        "PATCH",
        `/webhooks/${this.env.DISCORD_APPLICATION_ID}/${encodeURIComponent(i.token)}/messages/@original`,
        { content, allowed_mentions: { parse: [] } },
      );
    } catch {
      console.warn("비공개 응답 전송 실패", i.id);
    }
  }
}

export interface Role {
  id: string;
  name: string;
  permissions: string;
  managed?: boolean;
}
export interface Channel {
  id: string;
  name: string;
  type: number;
  parent_id?: string;
  permission_overwrites?: ReturnType<typeof overwrites>;
}

export function safeRole(env: Env, role: Role | undefined, name: string) {
  return (
    !!role &&
    role.name === name &&
    role.permissions === "0" &&
    !role.managed &&
    role.id !== env.GUILD_ID &&
    role.id !== env.STAFF_ROLE_ID &&
    validId(role.id)
  );
}

// @everyone의 열람을 막고 팀원과 운영진에게만 채팅·첨부·음성 권한을 부여한다.
export function overwrites(env: Env, role: string) {
  const view = 1n << 10n;
  const sendMessages = 1n << 11n;
  const attachFiles = 1n << 15n;
  const readHistory = 1n << 16n;
  const connect = 1n << 20n;
  const speak = 1n << 21n;
  const use = view | sendMessages | attachFiles | readHistory | connect | speak;
  return [
    { id: env.GUILD_ID, type: 0, allow: "0", deny: String(view) },
    ...[env.STAFF_ROLE_ID, role].map((id) => ({
      id,
      type: 0,
      allow: String(use),
      deny: "0",
    })),
    { id: env.DISCORD_APPLICATION_ID, type: 1, allow: String(view), deny: "0" },
  ];
}
