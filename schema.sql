-- 在 Supabase → SQL Editor 貼上執行（全部可重複執行，已存在的表 / 欄位會自動略過，不會清掉資料）
-- 這份是依目前 api/ 程式實際用到的資料表整理的版本

-- ===================== 1. 訂閱（核心） =====================
create table if not exists public.subscriptions (
  user_id uuid primary key references auth.users(id) on delete cascade,
  status text not null default 'inactive',      -- active / inactive
  period_no text,                               -- 藍新定期定額委託編號
  current_period_end timestamptz,
  last_auth_key text,                           -- 通知冪等用
  updated_at timestamptz not null default now()
);
-- 程式有用到、但舊版 schema 沒有的欄位
alter table public.subscriptions add column if not exists email text;
alter table public.subscriptions add column if not exists source text not null default 'none';   -- paid / trial / invite / manual / code / none
alter table public.subscriptions add column if not exists skip_auto_code boolean not null default false;
create index if not exists subscriptions_email_idx on public.subscriptions (email);

-- 從本站「開始訂閱」（定期定額）建立的訂單 → 對應的帳號
create table if not exists public.orders (
  mer_order_no text primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now()
);

-- ===================== 2. 後台用 =====================
-- 預先授權（還沒登入過的 email）
create table if not exists public.invites (
  email text primary key,
  days int not null,
  note text,
  created_at timestamptz not null default now(),
  used_at timestamptz
);

-- 匯入帳號權限用：固定到期日與原本的來源（沒有時照舊用 days 從首次登入起算）
alter table public.invites add column if not exists expires_at timestamptz;
alter table public.invites add column if not exists source text;

-- 系統設定（show_countdown / device_mode / device_limit / auto_assign_code）
create table if not exists public.settings (
  key text primary key,
  value text,
  updated_at timestamptz not null default now()
);

-- 裝置限制
create table if not exists public.devices (
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null,
  user_agent text,
  last_seen timestamptz not null default now(),
  primary key (user_id, device_id)
);

-- ===================== 3. 序號兌換（api/redeem.js） =====================
create table if not exists public.license_codes (
  code text primary key,                        -- XXXX-XXXX-XXXX，大寫
  days int not null check (days > 0),
  note text,
  created_at timestamptz not null default now(),
  used_by uuid references auth.users(id) on delete set null,
  used_email text,
  used_at timestamptz
);
alter table public.license_codes add column if not exists assigned_user_id uuid references auth.users(id) on delete set null;
alter table public.license_codes add column if not exists assigned_email text;
alter table public.license_codes add column if not exists assigned_at timestamptz;

-- ===================== 4. 藍新訂單編號兌換（api/redeem-order.js） =====================
-- 每筆藍新訂單只能兌換一次；帳號被刪除時保留紀錄（user_id 變 null），避免同一筆訂單被新帳號再兌換
create table if not exists public.order_redemptions (
  mer_order_no text primary key,                -- 藍新商店訂單編號（大小寫有差）
  user_id uuid references auth.users(id) on delete set null,
  email text,
  trade_no text,                                -- 藍新交易序號
  amt int,
  months int not null default 1,
  pay_time timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists order_redemptions_user_idx on public.order_redemptions (user_id);

-- ===================== 5. RLS =====================
-- 開啟 RLS 且沒有任何 policy = 前端（anon / 登入者）完全無法讀寫；只有後端 service_role 能存取
alter table public.subscriptions     enable row level security;
alter table public.orders            enable row level security;
alter table public.invites           enable row level security;
alter table public.settings          enable row level security;
alter table public.devices           enable row level security;
alter table public.license_codes     enable row level security;
alter table public.order_redemptions enable row level security;

-- ===================== （選用）清除舊版沒用到的東西 =====================
-- 舊版 schema 的 payments / redeem_codes / redeem_attempts 與 extend_subscription 等函式，目前程式都沒有使用。
-- 留著不會影響任何功能；想清乾淨再把下面的註解拿掉執行（確認裡面沒有你要的資料）：
-- drop function if exists public.redeem_code(uuid, text, text);
-- drop function if exists public.claim_order(uuid, text);
-- drop function if exists public.record_payment(text, text, text, text, int);
-- drop function if exists public.apply_payment(text, uuid);
-- drop function if exists public.extend_subscription(uuid, interval, text);
-- drop table if exists public.redeem_attempts;
-- drop table if exists public.redeem_codes;
-- drop table if exists public.payments;

-- 查詢誰兌換了哪些訂單：
-- select * from public.order_redemptions order by created_at desc;
