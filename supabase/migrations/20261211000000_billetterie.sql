-- Billetterie : schéma, cloisonnement (RLS), stock partagé, billets, temps réel.
-- Tout ce qu'il faut pour recréer la base : `npx supabase db reset`.

create extension if not exists pg_net;
create extension if not exists pg_cron;

-- Schéma privé : non exposé par l'API REST (seul `public` l'est). Il porte la logique métier.
create schema app;

-- ───────────────────────────── 1. Comptes et rôles ─────────────────────────────

create type public.user_role as enum ('organisateur', 'participant');

create table public.profiles (
  id         uuid primary key references auth.users on delete cascade,
  email      text not null,
  role       public.user_role not null,
  created_at timestamptz not null default now()
);

-- Le rôle est figé à l'inscription. Il est lu dans `profiles`, jamais dans les métadonnées du JWT :
-- `user_metadata` est modifiable par l'utilisateur (auth.updateUser), `profiles` ne l'est pas.
create function app.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, email, role)
  values (new.id, new.email,
          case when new.raw_user_meta_data->>'role' = 'organisateur'
               then 'organisateur' else 'participant' end::public.user_role);
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function app.handle_new_user();

create function app.my_role() returns public.user_role
language sql stable security definer set search_path = '' as $$
  select role from public.profiles where id = auth.uid()
$$;

-- ───────────────────────────── 2. Tables métier ─────────────────────────────

create table public.events (
  id           uuid primary key default gen_random_uuid(),
  organizer_id uuid not null default auth.uid() references public.profiles on delete cascade,
  title        text not null check (length(trim(title)) between 1 and 200),
  starts_at    timestamptz not null,
  venue        text not null check (length(trim(venue)) between 1 and 200),
  capacity     int  not null check (capacity > 0),
  seats_taken  int  not null default 0,
  created_at   timestamptz not null default now(),
  -- Dernier rempart : même un bug applicatif ne peut pas survendre.
  constraint no_oversell check (seats_taken between 0 and capacity)
);

-- Canaux partenaires. La clé d'API n'est jamais stockée, seulement son SHA-256.
create table public.resellers (
  id           uuid primary key default gen_random_uuid(),
  code         text not null unique check (code ~ '^[a-z0-9-]+$' and code <> 'site'),
  name         text not null,
  api_key_hash text not null unique,
  created_at   timestamptz not null default now()
);

create table public.reservations (
  id              uuid primary key default gen_random_uuid(),
  event_id        uuid not null references public.events on delete cascade,
  channel         text not null,                              -- 'site' ou code du revendeur
  reseller_id     uuid references public.resellers,
  user_id         uuid references public.profiles on delete cascade,
  buyer           text not null,                              -- e-mail du participant ou référence client du revendeur
  idempotency_key text not null check (length(idempotency_key) between 8 and 200),
  status          text not null default 'pending'
                  check (status in ('pending', 'confirmed', 'cancelled', 'expired')),
  expires_at      timestamptz,                                -- fin de l'option tant que status = 'pending'
  created_at      timestamptz not null default now(),
  confirmed_at    timestamptz,
  check ((user_id is null) <> (reseller_id is null)),
  -- Pas de double vente : une demande rejouée retombe sur la même ligne.
  unique (channel, idempotency_key)
);
-- Une seule place active par participant et par événement.
create unique index one_active_seat_per_participant
  on public.reservations (event_id, user_id) where status in ('pending', 'confirmed');
create index reservations_event_idx   on public.reservations (event_id, status);
create index reservations_pending_idx on public.reservations (expires_at) where status = 'pending';

-- Un billet par réservation : la clé primaire rend la génération idempotente.
create table public.tickets (
  reservation_id uuid primary key references public.reservations on delete cascade,
  status         text not null default 'generating'
                 check (status in ('generating', 'ready', 'failed', 'revoked')),
  qr_path        text,
  attempts       int  not null default 0,                    -- appels envoyés à la fonction
  created_at     timestamptz not null default now(),
  dispatched_at  timestamptz,
  ready_at       timestamptz
);

-- ───────────────────────────── 3. Stock partagé ─────────────────────────────
-- Règle de verrouillage : toute opération qui touche au stock prend d'abord le verrou de la ligne
-- `events` (FOR UPDATE). Les demandes d'un même événement sont donc traitées une par une, quel
-- que soit le canal ; deux événements différents ne se bloquent pas. Même ordre partout = pas d'interblocage.

-- Remise en vente des options expirées. Renvoie le nombre de places libérées.
create function app.release_expired(p_event uuid default null) returns int
language plpgsql security definer set search_path = '' as $$
declare
  v_event uuid;
  v_n int;
  v_total int := 0;
begin
  for v_event in
    select distinct event_id from public.reservations
    where status = 'pending' and expires_at < now() and (p_event is null or event_id = p_event)
  loop
    perform 1 from public.events where id = v_event for update;
    with expired as (
      update public.reservations set status = 'expired'
      where event_id = v_event and status = 'pending' and expires_at < now()
      returning 1
    ) select count(*) into v_n from expired;
    if v_n > 0 then
      update public.events set seats_taken = seats_taken - v_n where id = v_event;
      v_total := v_total + v_n;
    end if;
  end loop;
  return v_total;
end $$;

-- Ce que l'appelant reçoit d'une réservation : pas les colonnes internes.
create function app.reservation_json(r public.reservations) returns jsonb
language sql immutable set search_path = '' as $$
  select to_jsonb(r) - 'idempotency_key' - 'reseller_id'
$$;

create function app.reserve(p_event uuid, p_channel text, p_reseller uuid, p_user uuid,
                            p_buyer text, p_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  ev public.events;
  r  public.reservations;
begin
  if p_key is null or length(p_key) not between 8 and 200 then
    return jsonb_build_object('status', 'invalid_idempotency_key');
  end if;

  select * into ev from public.events where id = p_event for update;      -- verrou du stock
  if not found then return jsonb_build_object('status', 'not_found'); end if;

  -- Demande rejouée : on renvoie la réservation déjà créée, sans toucher au stock.
  select * into r from public.reservations where channel = p_channel and idempotency_key = p_key;
  if found then
    if r.event_id <> p_event then return jsonb_build_object('status', 'key_conflict'); end if;
    return jsonb_build_object('status', 'replayed', 'reservation', app.reservation_json(r));
  end if;

  if ev.starts_at < now() then return jsonb_build_object('status', 'event_closed'); end if;

  perform app.release_expired(p_event);

  if p_user is not null and exists (
       select 1 from public.reservations
       where event_id = p_event and user_id = p_user and status in ('pending', 'confirmed')) then
    return jsonb_build_object('status', 'already_reserved');
  end if;

  begin
    update public.events set seats_taken = seats_taken + 1
    where id = p_event and seats_taken < capacity;
    if not found then return jsonb_build_object('status', 'sold_out'); end if;

    insert into public.reservations (event_id, channel, reseller_id, user_id, buyer, idempotency_key, expires_at)
    values (p_event, p_channel, p_reseller, p_user, coalesce(nullif(trim(p_buyer), ''), 'inconnu'),
            p_key, now() + interval '10 minutes')
    returning * into r;
  exception when unique_violation then
    -- La même clé vient d'être utilisée pour un autre événement (verrou différent) : le bloc est annulé,
    -- le compteur de places aussi.
    return jsonb_build_object('status', 'key_conflict');
  end;
  return jsonb_build_object('status', 'reserved', 'reservation', app.reservation_json(r));
end $$;

-- Verrouille l'événement puis la réservation, si elle appartient bien à l'appelant.
create function app.lock_reservation(p_id uuid, p_user uuid, p_reseller uuid) returns public.reservations
language plpgsql security definer set search_path = '' as $$
declare
  v_event uuid;
  r public.reservations;
begin
  select event_id into v_event from public.reservations
  where id = p_id and (user_id = p_user or reseller_id = p_reseller);
  if not found then return null; end if;
  perform 1 from public.events where id = v_event for update;
  select * into r from public.reservations where id = p_id for update;
  return r;
end $$;

create function app.confirm(p_id uuid, p_user uuid, p_reseller uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.reservations;
begin
  r := app.lock_reservation(p_id, p_user, p_reseller);
  if r.id is null then return jsonb_build_object('status', 'not_found'); end if;
  if r.status = 'pending' and r.expires_at >= now() then
    update public.reservations set status = 'confirmed', confirmed_at = now(), expires_at = null
    where id = p_id returning * into r;
  elsif r.status = 'pending' then                         -- option échue mais pas encore balayée
    perform app.release_expired(r.event_id);
    select * into r from public.reservations where id = p_id;
  end if;
  return jsonb_build_object('status', r.status, 'reservation', app.reservation_json(r));   -- confirmer deux fois = même réponse
end $$;

create function app.cancel(p_id uuid, p_user uuid, p_reseller uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  r public.reservations;
begin
  r := app.lock_reservation(p_id, p_user, p_reseller);
  if r.id is null then return jsonb_build_object('status', 'not_found'); end if;
  if r.status in ('pending', 'confirmed') then
    update public.reservations set status = 'cancelled', expires_at = null where id = p_id returning * into r;
    update public.events set seats_taken = seats_taken - 1 where id = r.event_id;   -- la place revient en stock
    -- Le billet est révoqué, pas supprimé : Realtime diffuse les suppressions à tous les abonnés,
    -- alors qu'une mise à jour reste filtrée par les RLS.
    update public.tickets set status = 'revoked' where reservation_id = p_id;
  end if;
  return jsonb_build_object('status', r.status, 'reservation', app.reservation_json(r));
end $$;

-- ───────────────────────────── 4. Billets : webhook vers OpenFaaS ─────────────────────────────
-- L'URL et le secret du webhook sont dans Supabase Vault (déposés par setup.sh), pas dans le dépôt.
-- La requête est signée : HMAC-SHA256(secret, "<horodatage>.<corps>").

create function app.dispatch_ticket(p_reservation uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_url text;
  v_secret text;
  v_ts text := extract(epoch from now())::bigint::text;
  v_body jsonb := jsonb_build_object('reservation_id', p_reservation);
begin
  select decrypted_secret into v_url    from vault.decrypted_secrets where name = 'ticket_webhook_url';
  select decrypted_secret into v_secret from vault.decrypted_secrets where name = 'ticket_webhook_secret';
  if v_url is null or v_secret is null then
    raise warning 'webhook billet non configuré (lancer setup.sh)';
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := v_body,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'X-Timestamp', v_ts,
      'X-Signature', encode(extensions.hmac(v_ts || '.' || v_body::text, v_secret, 'sha256'), 'hex')));
  update public.tickets set dispatched_at = now(), attempts = attempts + 1 where reservation_id = p_reservation;
end $$;

-- À la confirmation : le billet apparaît « en cours de génération », la fonction est appelée en asynchrone.
create function app.on_reservation_confirmed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.tickets (reservation_id) values (new.id) on conflict do nothing;
  perform app.dispatch_ticket(new.id);
  return new;
end $$;

create trigger reservation_confirmed after update of status on public.reservations
  for each row when (new.status = 'confirmed' and old.status is distinct from 'confirmed')
  execute function app.on_reservation_confirmed();

-- Relance des billets restés en attente plus d'une minute (pg_net ne réessaie pas : la table `tickets`
-- sert de boîte d'envoi). Après 3 tentatives, le billet passe en échec au lieu de boucler sans fin :
-- `select * from tickets where status = 'failed'` est la file des cas à traiter à la main.
create function app.retry_tickets() returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.tickets set status = 'failed'
  where status = 'generating' and attempts >= 3
    and coalesce(dispatched_at, created_at) < now() - interval '1 minute';
  perform app.dispatch_ticket(reservation_id) from public.tickets
  where status = 'generating' and coalesce(dispatched_at, created_at) < now() - interval '1 minute';
end $$;

-- Tâches planifiées.
select cron.schedule('release-expired-holds', '30 seconds', 'select app.release_expired()');
select cron.schedule('retry-pending-tickets', '* * * * *', 'select app.retry_tickets()');

-- ───────────────────────────── 5. API exposée ─────────────────────────────

-- 5a. Participants connectés (canal « site »), via supabase.rpc().
create function public.reserve_seat(p_event_id uuid, p_idempotency_key text) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
  if app.my_role() is distinct from 'participant' then
    raise exception 'réservé aux participants' using errcode = '42501';
  end if;
  if p_idempotency_key is null or length(p_idempotency_key) not between 8 and 150 then
    return jsonb_build_object('status', 'invalid_idempotency_key');
  end if;
  -- La clé est préfixée par l'identifiant du participant : deux utilisateurs qui choisiraient la même
  -- clé ne peuvent pas retomber sur la réservation l'un de l'autre.
  return app.reserve(p_event_id, 'site', null, auth.uid(),
                     (select email from public.profiles where id = auth.uid()),
                     auth.uid()::text || ':' || p_idempotency_key);
end $$;

create function public.confirm_reservation(p_reservation_id uuid) returns jsonb
language sql security definer set search_path = '' as $$
  select app.confirm(p_reservation_id, auth.uid(), null)
$$;

create function public.cancel_reservation(p_reservation_id uuid) returns jsonb
language sql security definer set search_path = '' as $$
  select app.cancel(p_reservation_id, auth.uid(), null)
$$;

-- 5b. Revendeurs : appelées uniquement par la fonction OpenFaaS `reseller-api` (clé secrète).
-- Le revendeur est identifié par l'empreinte de sa clé d'API ; il n'atteint que ses propres ventes.
create function app.reseller_by_key(p_api_key_hash text) returns public.resellers
language sql stable security definer set search_path = '' as $$
  select r from public.resellers r where r.api_key_hash = p_api_key_hash
$$;

create function public.reseller_reserve(p_api_key_hash text, p_event_id uuid, p_idempotency_key text, p_buyer text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare rs public.resellers := app.reseller_by_key(p_api_key_hash);
begin
  if rs.id is null then return jsonb_build_object('status', 'unauthorized'); end if;
  return app.reserve(p_event_id, rs.code, rs.id, null, p_buyer, p_idempotency_key);
end $$;

create function public.reseller_confirm(p_api_key_hash text, p_reservation_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare rs public.resellers := app.reseller_by_key(p_api_key_hash);
begin
  if rs.id is null then return jsonb_build_object('status', 'unauthorized'); end if;
  return app.confirm(p_reservation_id, null, rs.id);
end $$;

create function public.reseller_cancel(p_api_key_hash text, p_reservation_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare rs public.resellers := app.reseller_by_key(p_api_key_hash);
begin
  if rs.id is null then return jsonb_build_object('status', 'unauthorized'); end if;
  return app.cancel(p_reservation_id, null, rs.id);
end $$;

create function public.reseller_sales(p_api_key_hash text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare rs public.resellers := app.reseller_by_key(p_api_key_hash);
begin
  if rs.id is null then return jsonb_build_object('status', 'unauthorized'); end if;
  return jsonb_build_object('status', 'ok', 'channel', rs.code, 'sales', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', r.id, 'event_id', r.event_id, 'buyer', r.buyer, 'status', r.status,
             'created_at', r.created_at, 'expires_at', r.expires_at,
             'ticket', (select t.status from public.tickets t where t.reservation_id = r.id))
           order by r.created_at)
    from public.reservations r where r.reseller_id = rs.id), '[]'::jsonb));
end $$;

-- Événements à venir et places restantes (le stock est commun à tous les canaux).
create function public.reseller_events(p_api_key_hash text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare rs public.resellers := app.reseller_by_key(p_api_key_hash);
begin
  if rs.id is null then return jsonb_build_object('status', 'unauthorized'); end if;
  return jsonb_build_object('status', 'ok', 'events', coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', e.id, 'title', e.title, 'starts_at', e.starts_at, 'venue', e.venue,
             'capacity', e.capacity, 'remaining', e.capacity - e.seats_taken)
           order by e.starts_at)
    from public.events e where e.starts_at >= now()), '[]'::jsonb));
end $$;

-- Chemin du QR code d'une vente du revendeur (la fonction en fait une URL signée).
create function public.reseller_ticket(p_api_key_hash text, p_reservation_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  rs public.resellers := app.reseller_by_key(p_api_key_hash);
  t public.tickets;
begin
  if rs.id is null then return jsonb_build_object('status', 'unauthorized'); end if;
  select t2.* into t from public.tickets t2 join public.reservations r on r.id = t2.reservation_id
  where r.id = p_reservation_id and r.reseller_id = rs.id;
  if not found then return jsonb_build_object('status', 'not_found'); end if;
  return jsonb_build_object('status', t.status, 'qr_path', t.qr_path);
end $$;

-- 5c. Ventes par canal pour l'organisateur. security_invoker : la vue applique les RLS de l'appelant.
create view public.event_sales_by_channel with (security_invoker = true) as
select event_id, channel,
       count(*) filter (where status = 'confirmed') as confirmed,
       count(*) filter (where status = 'pending')   as pending,
       count(*) filter (where status = 'cancelled') as cancelled,
       count(*) filter (where status = 'expired')   as expired
from public.reservations group by event_id, channel;

-- ───────────────────────────── 6. Cloisonnement : droits et RLS ─────────────────────────────
-- Deux niveaux : (1) GRANT minimal par table et par colonne, (2) politiques RLS par ligne.
-- Aucune écriture directe sur reservations/tickets : tout passe par les fonctions ci-dessus.

alter table public.profiles     enable row level security;
alter table public.events       enable row level security;
alter table public.resellers    enable row level security;
alter table public.reservations enable row level security;
alter table public.tickets      enable row level security;

revoke all on all tables in schema public from anon, authenticated;
grant select on public.profiles, public.events, public.tickets, public.event_sales_by_channel to authenticated;
-- Réservations : ni la clé d'idempotence ni le revendeur ne sont lisibles, même par l'organisateur.
grant select (id, event_id, channel, user_id, buyer, status, expires_at, created_at, confirmed_at)
  on public.reservations to authenticated;
-- L'organisateur ne peut écrire que ces colonnes : ni organizer_id, ni seats_taken.
grant insert (title, starts_at, venue, capacity) on public.events to authenticated;
grant update (title, starts_at, venue, capacity) on public.events to authenticated;
grant all on all tables in schema public to service_role;

create policy "son propre profil" on public.profiles for select to authenticated
  using (id = (select auth.uid()));

create policy "événements visibles par tout utilisateur connecté" on public.events for select to authenticated
  using (true);
create policy "un organisateur crée ses événements, à venir" on public.events for insert to authenticated
  with check (organizer_id = (select auth.uid()) and (select app.my_role()) = 'organisateur'
              and starts_at > now());
create policy "un organisateur modifie ses événements" on public.events for update to authenticated
  using (organizer_id = (select auth.uid()))
  with check (organizer_id = (select auth.uid()) and (select app.my_role()) = 'organisateur'
              and starts_at > now());

create policy "le participant voit ses réservations, l'organisateur celles de ses événements"
  on public.reservations for select to authenticated
  using (user_id = (select auth.uid())
         or exists (select 1 from public.events e
                    where e.id = event_id and e.organizer_id = (select auth.uid())));

create policy "le billet n'est visible que par son titulaire" on public.tickets for select to authenticated
  using (exists (select 1 from public.reservations r
                 where r.id = reservation_id and r.user_id = (select auth.uid())));

-- Fonctions : rien n'est exécutable par défaut, on ouvre au cas par cas.
revoke execute on all functions in schema public, app from public, anon, authenticated;
grant usage on schema app to authenticated;
grant execute on function app.my_role() to authenticated;
grant execute on function public.reserve_seat(uuid, text),
                          public.confirm_reservation(uuid),
                          public.cancel_reservation(uuid) to authenticated;
grant execute on all functions in schema public to service_role;

-- ───────────────────────────── 7. Stockage des QR codes ─────────────────────────────
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('tickets', 'tickets', false, 102400, array['image/png']);

-- Lecture seule, et seulement le fichier rattaché à un billet dont on est titulaire.
create policy "le titulaire lit le QR code de son billet" on storage.objects for select to authenticated
  using (bucket_id = 'tickets' and exists (
    select 1 from public.tickets t join public.reservations r on r.id = t.reservation_id
    where t.qr_path = objects.name and t.status = 'ready' and r.user_id = (select auth.uid())));

-- ───────────────────────────── 8. Temps réel ─────────────────────────────
-- Realtime applique les mêmes RLS : chacun ne reçoit que les lignes qu'il a le droit de lire.
alter publication supabase_realtime add table public.events, public.reservations, public.tickets;
