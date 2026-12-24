-- 봇 전체에서 최근 1초 동안 예약한 요청만 집계한다. 개인 식별 정보는 기록하지 않는다.
CREATE TABLE discord_window (expires INTEGER NOT NULL);
