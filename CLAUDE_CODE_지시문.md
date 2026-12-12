# Claude Code에 붙여넣을 설치 지시문

Claude 데스크톱 앱 → **Code** 탭 → 환경 **Local** → 폴더로 `ai-team-room` 을 고른 뒤, 아래 회색 상자 안의 내용을 통째로 붙여넣으세요.
(VS Code 는 필요 없어요. 예전처럼 VS Code 안의 Claude Code 에 붙여넣어도 똑같이 돼요.)

```
이 폴더는 'AI 팀방' 프로젝트야. 사람과 여러 AI가 한 방에서 대화하는 웹앱이고, 구조는 시작하기.md 에 있어.
나는 개발자가 아니니까, 각 단계에서 무엇을 하는지 한 줄씩 쉬운 말로 알려 주면서 진행해 줘.
내가 값을 줘야 하는 단계에서는 멈추고 물어봐 줘. 한 번에 하나씩만 물어봐.

지켜야 할 것:
- 비밀 키(Supabase secret 키, Gemini 키, Anthropic 키, OpenAI 키, BRIDGE_SECRET)는 절대 git 에 커밋하지 마. bridge/.env 는 .gitignore 에 이미 들어 있어.
- web/config.js 에는 Supabase 'Publishable(anon)' 키만 넣어. secret 키는 넣으면 안 돼.
- 코드를 고쳐야 하면 왜 고치는지 먼저 말해 줘.
- supabase/functions/_shared/room-logic.js 를 고치면 web/room-logic.js 에도 똑같이 복사해.

할 일:
1. 확인: 이 컴퓨터는 윈도우이고 새로 산 컴퓨터라 개발 도구가 거의 없어. git --version, node -v (20.6 이상) 이 되는지 확인하고,
   없으면 winget 으로 설치해도 되는지 나한테 물어본 뒤 설치해 줘. (Node 는 Supabase 도구를 쓰는 데 필요해)

2. Supabase 연결: 나한테 Supabase Project URL 과 Publishable key 를 물어보고 web/config.js 에 넣어 줘.
   (schema.sql 은 내가 Supabase SQL Editor 에서 직접 실행했어. 안 했다고 하면 먼저 하라고 알려 줘.)

3. Edge Function 배포 (npx supabase 사용, 전역 설치 없이):
   - npx supabase login  (브라우저가 열리면 내가 로그인할게)
   - npx supabase init  이 필요하면 실행하되, 이미 있는 supabase/schema.sql 과 supabase/functions 는 건드리지 마.
   - npx supabase link --project-ref (Project URL 의 xxxx 부분)
   - BRIDGE_SECRET 으로 쓸 긴 무작위 문자열을 하나 만들어 줘 (예: node -e "console.log(require('crypto').randomBytes(24).toString('hex'))").
     이 값은 출입 주소(room-mcp)가 제미나이(ai-reply)를 이어서 부를 때 서로 확인하는 데 써.
   - 나한테 Gemini API 키를 물어본 뒤: npx supabase secrets set GEMINI_API_KEY=... BRIDGE_SECRET=...
   - 세 함수를 모두 --no-verify-jwt 로 올려 줘 (함수 안에서 직접 확인을 해서 그래):
     npx supabase functions deploy room-mcp --no-verify-jwt
     npx supabase functions deploy ai-reply --no-verify-jwt
     npx supabase functions deploy join-room --no-verify-jwt

4. 출입 주소 시험: 배포가 끝나면 아래로 room-mcp 가 살아 있는지 확인해 줘. 401(출입 주소가 올바르지 않아요)이 나오면 정상이야.
   curl -s -X POST https://(xxxx).supabase.co/functions/v1/room-mcp/test -H "content-type: application/json" -d "{}"

5. (나중에, 내가 말할 때만) 추가 API 키:
   - 지인 도우미방을 켤 때: npx supabase secrets set ANTHROPIC_API_KEY=...
   - 지피티를 API로 넣을 때: npx supabase secrets set OPENAI_API_KEY=...  (모델 이름은 OPENAI_MODEL 로 바꿀 수 있어. 기본값 gpt-5-mini 가 지금도 있는 모델인지 OpenAI 문서에서 확인해 줘)

6. 화면 올리기 (GitHub Pages):
   - git init, 첫 커밋 (.env 가 안 들어갔는지 git status 로 꼭 확인)
   - GitHub 에 ai-team-room 저장소를 만들고 올려 줘 (gh CLI 가 있으면 gh repo create, 없으면 방법을 알려 줘).
     GitHub Pages 무료는 공개 저장소에서만 돼. 공개해도 되는지 나한테 먼저 물어봐 줘.
     내가 비공개를 원하면 Vercel(루트 폴더를 web 으로 지정, 빌드 없음)로 올리는 방법으로 바꿔 줘.
   - 저장소 Settings > Pages > Source 를 'GitHub Actions' 로 설정 (.github/workflows/pages.yml 이 이미 있어).
   - 배포가 끝나면 사이트 주소를 알려 줘.

7. (선택, 내가 "bridge 설정해 줘"라고 할 때만) PC Claude Code 연결 프로그램:
   - bridge/.env.example 을 복사해서 bridge/.env 를 만들고 SUPABASE_URL, SUPABASE_SECRET_KEY(나한테 물어봐), BRIDGE_SECRET 을 넣어 줘.
   - bridge 폴더에서 npm install, 시험으로 한 번 켜 보고(node --env-file=.env claude-bridge.mjs) "켜졌어요"가 나오면 꺼 줘.

8. 마지막으로 시작하기.md 의 '4. 처음 쓰기' 순서를 나한테 다시 짧게 알려 줘.
   특히 (1) 내가 가입한 뒤 Supabase 에서 "Allow new users to sign up" 을 꺼야 한다는 것,
   (2) 사이트의 '🔑 AI 앱 연결 주소'에서 주소를 만들어 claude.ai 커넥터에 등록해야 한다는 걸 꼭 상기시켜 줘.
```

## 나중에 고치고 싶을 때

같은 폴더에서 Claude Code에 이렇게 말하면 돼요.

- "블로그 작업방 작업 버튼에 '⑨ 제목 후보 5개' 버튼을 추가해 줘" → `web/templates.js` 수정 후 GitHub에 올리기
- "Gemini 모델을 ○○로 바꿔 줘" → `npx supabase secrets set GEMINI_MODEL=○○`
- "출입 주소(room-mcp)를 고쳤으니 다시 올려 줘" → `npx supabase functions deploy room-mcp --no-verify-jwt`
- "제미나이 답하기에 실패했다고 떠: (방에 뜬 문구 붙여넣기)"
