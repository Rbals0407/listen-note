# 듣기 노트 설정 (폰으로 따라 하기, 약 15분)

유튜브 링크만 넣으면 자막·해석·핵심 표현이 자동으로 채워지는 쉐도잉 앱이에요.
맥과 폰이 같은 계정을 쓰면 서로 바로 동기화돼요.

## 구조 한눈에

| 어디 | 하는 일 | 넣는 값 |
|---|---|---|
| GitHub Pages (이 저장소) | 화면 (폰·맥 공용) | Supabase URL, 공개 키 → 앱 화면에서 처음 한 번 입력 |
| Supabase DB | 영상·문장·해석 저장, 실시간 동기화 | `supabase/schema.sql` 실행 |
| Supabase Edge Function `add-video` | 유튜브 자막 가져오기 + Gemini 호출 | 비밀값 `GEMINI_API_KEY`, `ALLOWED_EMAIL` |

- **Edge Function**: Supabase 서버에서 돌아가는 작은 프로그램. Gemini 키를 여기에만 두니까 웹페이지에 키가 드러나지 않아요.
- **RLS(Row Level Security)**: 로그인한 본인 데이터만 읽고 쓰게 막는 규칙. 공개 키가 페이지에 보여도 데이터는 안전해요.
- GitHub Pages는 `.env` 파일을 읽지 못해서, 값은 위 표의 위치에 넣어요. `.env.example`에 양식이 있어요.

## 1. Supabase 프로젝트 만들기
1. supabase.com 에서 가입 → **New project** (지역은 미국 아무 곳, 비밀번호는 아무거나 적어 두기).

## 2. 테이블 만들기
1. 왼쪽 메뉴 **SQL Editor** → 새 쿼리.
2. 이 저장소의 `supabase/schema.sql` 내용을 통째로 붙여넣기 → **Run**.
3. "Success" 가 나오면 끝.

## 3. 내 계정 만들고, 다른 사람 가입 막기
1. **Authentication → Users → Add user → Create new user**: 이메일·비밀번호 입력, **Auto Confirm User** 켜기.
2. **Authentication → Sign In / Providers**(메뉴 이름이 조금 다를 수 있음)에서 **Allow new users to sign up** 끄기.

## 4. Gemini API 키 받기
1. aistudio.google.com/apikey → **Create API key** → 복사.
2. 무료 등급은 분당·하루 요청 수 제한이 있어요. 긴 영상은 해석이 일부 비면 앱의 **남은 해석 만들기**를 누르면 돼요.

## 5. Edge Function 올리기
1. 왼쪽 메뉴 **Edge Functions → Deploy a new function → Via Editor**.
2. 이름을 정확히 `add-video` 로.
3. 이 저장소의 `supabase/functions/add-video/index.ts` 내용을 통째로 붙여넣기 (GitHub에서 파일 열고 **Raw** → 전체 선택 → 복사).
4. **Deploy function**.
5. **Edge Functions → Secrets**(또는 Environment variables)에 두 개 추가:
   - `GEMINI_API_KEY` = 4번에서 복사한 키
   - `ALLOWED_EMAIL` = 3번에서 만든 내 이메일

## 6. 앱 연결
1. **Project Settings → API**(또는 API Keys)에서 **Project URL** 과 **anon public 키**(또는 `sb_publishable_...` 키)를 복사.
   - `service_role` / `sb_secret_...` 키는 절대 쓰지 마세요.
2. 앱 주소를 열면 "처음 설정" 화면이 나와요 → 두 값 붙여넣기 → 로그인.
3. 폰 홈 화면에 추가: 아이폰 Safari **공유 → 홈 화면에 추가** / 안드로이드 Chrome **⋮ → 홈 화면에 추가**.
   - 홈 화면 앱은 Safari와 저장 공간이 따로라서, 홈 화면 앱에서 한 번 더 설정·로그인해야 해요.

## 쓰는 법
- 유튜브 앱 → 공유 → 링크 복사 → 앱에서 **붙여넣기 → 추가**.
- 문장을 누르면 그 시간으로 이동해 재생. **한 문장 반복**, **0.75x / 1x**, **해석 가리기**(가린 해석은 눌러서 하나씩 보기).

## 업데이트할 때 (코드가 바뀌었다고 안내받으면)
1. **SQL Editor**에서 `supabase/schema.sql` 전체를 다시 붙여넣고 **Run** (여러 번 해도 안전해요).
2. **Edge Functions → add-video → Code**에서 내용을 전부 지우고 새 `index.ts`를 붙여넣기 → **Deploy updates**.

## 긴 영상
- 유튜브 자막을 못 가져오면 Gemini가 영상을 5분씩 나눠 듣고 받아 적어요. 60분 영상이면 몇 분 걸려요.
- 중간에 멈추면 영상을 열었을 때 앱이 알아서 이어서 해요. **이어서 하기** 버튼도 있어요.
- Gemini 무료 등급은 하루에 유튜브 영상 8시간까지만 들을 수 있어요.

## 안 될 때
- **"로그인이 필요해요" / 401**: 다시 로그인. 계속되면 함수 이름이 `add-video` 인지 확인.
- **"허용되지 않은 계정이에요"**: `ALLOWED_EMAIL` 이 로그인 이메일과 같은지 확인.
- **"Gemini 오류 400/403"**: 키를 다시 확인. 모델 이름 문제면 Secrets에 `GEMINI_MODEL` 을 추가해 다른 모델 이름을 넣기.
- **"유튜브 자막을 못 가져와서 Gemini가…"**: 유튜브가 서버 접속을 막은 경우예요. Gemini가 영상을 직접 듣고 만들어서 시간이 조금 어긋날 수 있어요. 공개 영상만 돼요.
- 문제를 볼 때: **Edge Functions → add-video → Logs**.
