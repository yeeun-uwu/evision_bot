-- 서버/채널별 경로와 Discord가 알려준 공유 한도를 다음 실행에서도 사용한다.
CREATE TABLE discord_limits (
  route TEXT PRIMARY KEY,
  bucket TEXT,
  until_ms INTEGER NOT NULL
);
