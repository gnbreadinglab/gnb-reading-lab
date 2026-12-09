-- Supabase SQL Editor에서 실행하세요.
-- service_role 키는 서버에서만 사용하며 브라우저에 절대 넣지 않습니다.
create table if not exists public.reading_lessons (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,
  title text not null,
  level text not null default '',
  items jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);

alter table public.reading_lessons enable row level security;

-- 브라우저 anon/authenticated role에는 직접 테이블 접근을 허용하지 않습니다.
revoke all on public.reading_lessons from anon, authenticated;
grant all on public.reading_lessons to service_role;

create index if not exists reading_lessons_updated_at_idx
  on public.reading_lessons(updated_at desc);
