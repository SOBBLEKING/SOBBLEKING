create or replace function public.sk_sync_customer_order_status()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'UPDATE' then
    if new.customer_status is distinct from old.customer_status then
      return new;
    end if;

    if new.payment_status is distinct from old.payment_status and new.payment_status = 'refunded' then
      new.customer_status := 'refunded';
    elsif new.payment_status is distinct from old.payment_status and new.payment_status = 'paid' then
      new.customer_status := 'paid_confirmed';
    elsif new.order_status is distinct from old.order_status then
      if new.order_status = 'completed' then
        new.customer_status := 'completed';
      elsif new.order_status = 'processing' then
        new.customer_status := 'processing';
      elsif new.order_status = 'cancelled' then
        new.customer_status := 'cancelled';
      elsif new.order_status = 'pending' and new.payment_status = 'unpaid' then
        new.customer_status := 'waiting_payment';
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists sk_orders_sync_customer_status on public.sk_orders;
create trigger sk_orders_sync_customer_status
before update on public.sk_orders
for each row execute function public.sk_sync_customer_order_status();
