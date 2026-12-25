// Print by default. Only upsert this application's guild command on explicit --apply.
const command = {
  name: "팀",
  type: 1,
  description: "운영진용 팀 편성",
  options: [
    ...["생성", "일괄"].map((name, index) => ({
      type: 1,
      name,
      description: index ? "여러 팀 생성 또는 재시도" : "팀 하나 생성 또는 재시도",
      options: [
        {
          type: 3,
          name: "이름",
          description: index
            ? "쉼표로 구분한 팀 이름 최대 20개 (예: 기획, 디자인, 개발)"
            : "팀 이름 (예: 기획)",
          required: true,
          max_length: index ? 1000 : 60,
        },
      ],
    })),
    { type: 1, name: "현황", description: "팀 생성과 참여판 상태 확인" },
    ...["배정", "해제"].map((name) => ({
      type: 1,
      name,
      description: name === "배정" ? "멤버에게 팀 역할 추가" : "멤버의 해당 팀 역할만 해제",
      options: [
        {
          type: 3,
          name: "이름",
          description: "생성이 완료된 팀 이름",
          required: true,
          max_length: 60,
        },
        { type: 6, name: "멤버", description: "대상 서버 멤버", required: true },
      ],
    })),
  ],
};
if (process.argv.length === 2) console.log(JSON.stringify(command, null, 2));
else {
  if (process.argv.length !== 3 || process.argv[2] !== "--apply")
    throw Error("미리보기는 인자 없이 실행하세요.");
  const { DISCORD_APPLICATION_ID: app, GUILD_ID: g, DISCORD_BOT_TOKEN: token } = process.env;
  if (![app, g].every((v) => /^[1-9]\d{16,19}$/.test(v)) || !token)
    throw Error("서버와 앱 ID, 봇 토큰이 필요합니다.");
  const response = await fetch(
    `https://discord.com/api/v10/applications/${app}/guilds/${g}/commands`,
    {
      method: "POST",
      headers: {
        Authorization: "Bot " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
    },
  );
  if (!response.ok) throw Error("등록 실패 HTTP " + response.status);
  const result = await response.json();
  if (result.name !== command.name || result.guild_id !== g) throw Error("등록 응답 확인 필요");
  console.log("등록 완료", result.guild_id, result.name, result.id);
}
