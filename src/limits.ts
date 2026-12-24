// 이 봇은 하나의 서버만 사용한다. 유저·역할·메시지 ID는 경로 키에 저장하지 않는다.
export function routeKey(method: string, path: string) {
  const route = path
    .replace(/\/members\/\d+\/roles\/\d+$/, "/members/:user/roles/:role")
    .replace(/\/messages\/\d+$/, "/messages/:message");
  return method + " " + route;
}

// Discord의 봇 전역 한도는 초당 50건이다. 버튼과 Cron의 예약도 한 트랜잭션으로 직렬화한다.
// 경로별 한도는 고정하지 않고 Discord가 반환한 버킷과 재시도 시각을 사용한다.
export async function reserveRequest(db: D1Database, route: string) {
  const now = Date.now();
  const availability = `
    SELECT (SELECT bucket FROM discord_limits WHERE route = ?1) AS bucket,
           MAX(COALESCE(MAX(until_ms), 0),
               (SELECT CASE WHEN COUNT(*) >= 50 THEN MIN(expires) ELSE 0 END FROM discord_window)
           ) AS until_ms
    FROM discord_limits
    WHERE route IN ('global', ?1)
       OR bucket = (SELECT bucket FROM discord_limits WHERE route = ?1)
  `;
  // 네트워크 요청이 진행되는 동안에는 자리를 계속 점유한다. 중단된 실행의 예약만 자동 만료된다.
  const expires = now + 30_000;
  const [, state, reservation] = await db.batch<{ bucket: string | null; until_ms: number }>([
    db.prepare("DELETE FROM discord_window WHERE expires <= ?").bind(now),
    db.prepare(availability).bind(route),
    db
      .prepare(
        `
      INSERT INTO discord_window (expires)
      SELECT ?2 FROM (${availability}) WHERE until_ms <= ?3
    `,
      )
      .bind(route, expires, now),
  ]);
  const limit = state!.results[0]!;
  return {
    rowId: reservation!.meta.last_row_id,
    expires,
    bucket: limit.bucket,
    wait: limit.until_ms > now ? Math.max(1, limit.until_ms - Date.now()) : 0,
  };
}

export async function recordLimit(
  db: D1Database,
  route: string,
  reservation: Awaited<ReturnType<typeof reserveRequest>>,
  response: Response,
  error?: { retry_after?: number; global?: boolean },
) {
  const { bucket: previous, rowId, expires } = reservation;
  const headers = response.headers;
  const hash = headers.get("X-RateLimit-Bucket");
  // 같은 해시라도 대상 서버 또는 채널이 다르면 별도 한도다.
  const bucket = hash ? route.split("/").slice(1, 3).join("/") + ":" + hash : previous;
  const limited = response.status === 429;
  const global =
    limited &&
    (error?.global ||
      headers.get("X-RateLimit-Global") === "true" ||
      headers.get("X-RateLimit-Scope") === "global");
  const now = Date.now();
  const toMillis = (value: unknown) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.ceil(n * 1000) : 0;
  };
  const reset =
    toMillis(headers.get("X-RateLimit-Reset-After")) ||
    Math.max(0, toMillis(headers.get("X-RateLimit-Reset")) - now);
  const remaining = headers.get("X-RateLimit-Remaining");
  const retry = limited
    ? Math.max(toMillis(headers.get("Retry-After")), toMillis(error?.retry_after)) || reset || 5000
    : 0;
  const delay = Math.max(retry, remaining === "0" ? reset : 0);
  // D1 왕복과 요청 전송 지연을 제외하고 응답 수신 이후 1초간 이 자리를 유지한다.
  const writes = [
    db
      .prepare("UPDATE discord_window SET expires=? WHERE rowid=? AND expires=?")
      .bind(now + 1000, rowId, expires),
  ];
  if (delay || bucket !== previous) {
    writes.push(
      db
        .prepare(
          `
      INSERT INTO discord_limits (route, bucket, until_ms) VALUES (?, ?, ?)
      ON CONFLICT (route) DO UPDATE SET
        bucket = excluded.bucket,
        until_ms = MAX(discord_limits.until_ms, excluded.until_ms)
    `,
        )
        .bind(global ? "global" : route, global ? null : bucket, delay ? now + delay : 0),
    );
  }
  await db.batch(writes);
  return delay;
}
