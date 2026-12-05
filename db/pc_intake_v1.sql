-- Explicit selection from the company PC's saved registration. A second PC
-- cannot replace the first through a blind retry or a concurrent claim.
create table if not exists sentlog_archive_private.pc_intake_receivers (
  owner_id uuid primary key,
  pc_device_id uuid not null references public.sentlog_devices(id) on delete restrict,
  selected_at timestamptz not null default now()
);
alter table sentlog_archive_private.pc_intake_receivers enable row level security;
revoke all on sentlog_archive_private.pc_intake_receivers from public, anon, authenticated;

create or replace function sentlog_archive_private.pc_intake_receiver(p_action text,p_pc_device_id uuid)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
  uid uuid := auth.uid();
  chosen uuid;
begin
  if uid is null then raise exception 'ログインを確認してください。'; end if;
  if p_action = 'claim' then
    perform 1 from public.sentlog_devices d
      where d.id=p_pc_device_id and d.owner_id=uid and d.device_type='pc' and d.active=true
        and not exists(select 1 from sentlog_archive_private.removed_device_registrations h where h.device_id=d.id)
      for share;
    if not found then raise exception 'このブラウザの会社PC登録を確認できません。'; end if;
    insert into sentlog_archive_private.pc_intake_receivers(owner_id,pc_device_id)
      values(uid,p_pc_device_id) on conflict(owner_id) do nothing;
  elsif p_action is distinct from 'inspect' then
    raise exception '受取先の操作を確認できません。';
  end if;
  select c.pc_device_id into chosen from sentlog_archive_private.pc_intake_receivers c where c.owner_id=uid;
  if p_action='claim' and chosen is distinct from p_pc_device_id then
    raise exception '別の会社PCが既に受取先です。登録を保持しました。';
  end if;
  return jsonb_build_object('receiver',chosen,'active',exists(
    select 1 from public.sentlog_devices d
    where d.id=chosen and d.owner_id=uid and d.device_type='pc' and d.active=true
      and not exists(select 1 from sentlog_archive_private.removed_device_registrations h where h.device_id=d.id)));
end;
$$;
revoke all on function sentlog_archive_private.pc_intake_receiver(text,uuid) from public, anon;
grant execute on function sentlog_archive_private.pc_intake_receiver(text,uuid) to authenticated;

create or replace function public.sentlog_pc_intake_receiver_v1(p_action text,p_pc_device_id uuid default null)
returns jsonb language sql security invoker set search_path='' as $$
 select sentlog_archive_private.pc_intake_receiver(p_action,p_pc_device_id);
$$;
revoke all on function public.sentlog_pc_intake_receiver_v1(text,uuid) from public, anon;
grant execute on function public.sentlog_pc_intake_receiver_v1(text,uuid) to authenticated;
