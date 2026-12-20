-- 듣기 노트: Supabase 테이블 만들기
-- Supabase 대시보드 > SQL Editor 에 통째로 붙여넣고 Run 을 누르세요. (한 번만)

-- 1) 영상 목록
create table if not exists public.videos (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  youtube_id  text not null,
  title       text,
  status      text not null default 'processing',  -- processing(만드는 중) | ready(완료) | error(실패)
  source      text,                                 -- captions(유튜브 자막) | gemini(Gemini가 영상을 듣고 만듦)
  error       text,
  progress    jsonb not null default '{}',             -- 긴 영상을 나눠 처리할 때 어디까지 했는지
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),      -- 마지막으로 일한 시간 (멈춘 걸 알아채는 데 씀)
  unique (user_id, youtube_id)
);

-- (이전 버전에서 업데이트할 때: 새 칸 추가. 이 파일 전체를 다시 Run 해도 안전해요)
alter table public.videos add column if not exists progress   jsonb not null default '{}';
alter table public.videos add column if not exists updated_at timestamptz not null default now();

-- 2) 문장 (타임스탬프 + 영어 + 해석 + 핵심 표현)
create table if not exists public.sentences (
  id           uuid primary key default gen_random_uuid(),
  video_id     uuid not null references public.videos(id) on delete cascade,
  user_id      uuid not null default auth.uid() references auth.users(id) on delete cascade,
  idx          int  not null,                 -- 문장 순서 (0부터)
  start_sec    double precision not null,     -- 시작 시간(초)
  end_sec      double precision not null,     -- 끝 시간(초)
  en           text not null,                 -- 영어 문장
  ko           text,                          -- 한국어 해석 (만드는 중이면 비어 있음)
  expressions  jsonb not null default '[]',   -- 핵심 표현 [{phrase, meaning}]
  unique (video_id, idx)
);
create index if not exists sentences_video_idx on public.sentences (video_id, idx);

-- 3) RLS: 로그인한 본인 데이터만 읽고 쓸 수 있게
alter table public.videos    enable row level security;
alter table public.sentences enable row level security;

drop policy if exists "own videos" on public.videos;
create policy "own videos" on public.videos
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "own sentences" on public.sentences;
create policy "own sentences" on public.sentences
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- 4) 실시간 동기화 켜기 (맥에서 넣으면 폰에 바로 보이게)
do $$
begin
  begin alter publication supabase_realtime add table public.videos;    exception when duplicate_object then null; end;
  begin alter publication supabase_realtime add table public.sentences; exception when duplicate_object then null; end;
end $$;

-- ───────── 외울 표현과 알림 (여기만 따로 Run 해도 되고, 여러 번 Run 해도 안전해요) ─────────
-- 5) 저장한 표현
create table if not exists public.cards (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  video_id    uuid,                           -- 나온 영상 (영상을 지워도 표현은 남음)
  idx         int,                            -- 나온 문장 번호
  en          text not null,                  -- 외울 표현
  ko          text not null,                  -- 뜻
  sent_en     text,                           -- 나온 문장
  sent_ko     text,
  box         int  not null default 0,        -- 몇 번 맞혔는지 (4가 되면 외운 표현)
  due         date not null default current_date,  -- 다시 물어볼 날 (앱이 폰 날짜로 넣음)
  done        boolean not null default false,
  asked_at    timestamptz,                    -- 마지막으로 알림에 나온 시간
  created_at  timestamptz not null default now(),
  unique (user_id, en, ko)
);

-- 6) 알림 받을 기기
create table if not exists public.push_subs (
  endpoint    text primary key,
  user_id     uuid not null default auth.uid() references auth.users(id) on delete cascade,
  p256dh      text not null,
  auth        text not null,
  tz          text not null default 'Asia/Seoul',  -- 그 기기가 있는 곳의 시간대 (앱을 열 때마다 맞춤)
  created_at  timestamptz not null default now()
);

-- 7) 서버만 쓰는 것: 알림 서명 열쇠(함수가 스스로 만듦), 보낸 기록(같은 시간에 두 번 안 보내게)
create table if not exists public.push_keys (id int primary key check (id = 1), pub text not null, jwk jsonb not null);
create table if not exists public.push_log  (slot text primary key, sent_at timestamptz not null default now());

alter table public.cards     enable row level security;
alter table public.push_subs enable row level security;
alter table public.push_keys enable row level security;  -- 규칙이 없어서 앱에서는 아무도 못 읽음
alter table public.push_log  enable row level security;
revoke all on public.push_keys, public.push_log from anon, authenticated;
grant select, insert, update, delete on public.cards, public.push_subs to authenticated;
grant select, insert, update, delete on public.cards, public.push_subs, public.push_keys, public.push_log to service_role;

drop policy if exists "own cards" on public.cards;
create policy "own cards" on public.cards
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

drop policy if exists "own push_subs" on public.push_subs;
create policy "own push_subs" on public.push_subs
  for all to authenticated
  using (user_id = (select auth.uid()))
  with check (user_id = (select auth.uid()));

-- 8) 시간표: 30분마다 함수를 깨움. 함수가 기기가 있는 곳 시간으로 아침 8시·오후 4시 반·밤 10시일 때만 보냄
create extension if not exists pg_cron;
create extension if not exists pg_net;
select cron.schedule('ln-remind', '0,30 * * * *', $job$
  select net.http_post(
    url := 'https://agqnxpcrrpvxftnmzokj.supabase.co/functions/v1/remind',
    body := '{"action":"cron"}'::jsonb,
    headers := '{"Content-Type":"application/json"}'::jsonb,
    timeout_milliseconds := 30000
  );
$job$);
