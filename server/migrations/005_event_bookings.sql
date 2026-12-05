BEGIN;

CREATE FUNCTION webos_expense.event_text(v jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT (jsonb_typeof(v)='string' AND length(v#>>'{}') BETWEEN 1 AND 160
        AND btrim(v#>>'{}')=v#>>'{}') IS TRUE
$$;

CREATE FUNCTION webos_expense.event_cents(v jsonb,currency text,minimum bigint) RETURNS bigint
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE cents numeric;
BEGIN
    IF jsonb_typeof(v) IS DISTINCT FROM 'number' THEN RAISE EXCEPTION 'Event amounts require integer cents'; END IF;
    cents:=(v#>>'{}')::numeric;
    IF cents<>trunc(cents) OR cents NOT BETWEEN minimum AND 9007199254740991
       OR (currency=ANY(ARRAY['JPY','KRW','CLP','VND']) AND mod(cents,100)<>0) THEN
        RAISE EXCEPTION 'Event amount is outside the currency’s supported units';
    END IF;
    RETURN cents::bigint;
END;
$$;

CREATE FUNCTION webos_expense.validate_event(event jsonb,expenses jsonb,state text) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE lo date; hi date; booked date; b jsonb; p jsonb; invoice jsonb; expense jsonb;
        currency text; net bigint; deposits bigint; cents bigint; quote bigint; actual bigint;
BEGIN
    IF jsonb_typeof(event) IS DISTINCT FROM 'object' OR jsonb_typeof(event->'bookings') IS DISTINCT FROM 'array'
       OR event-ARRAY['startDate','endDate','bookings']<>'{}' THEN
        RAISE EXCEPTION 'Invalid event report';
    END IF;
    lo:=webos_expense.civil_day(event->>'startDate');
    hi:=webos_expense.civil_day(event->>'endDate');
    IF lo>hi OR (state<>'draft' AND jsonb_array_length(event->'bookings')=0) OR EXISTS(
        SELECT FROM jsonb_array_elements(event->'bookings') x
        GROUP BY x->>'id' HAVING count(*)>1 OR coalesce(x->>'id','') !~ '^[A-Za-z0-9_-]{1,128}$'
    ) OR EXISTS(
        SELECT FROM jsonb_array_elements(event->'bookings') x WHERE x#>>'{invoice,expenseId}' IS NOT NULL
        GROUP BY x#>>'{invoice,expenseId}' HAVING count(*)>1
    ) THEN RAISE EXCEPTION 'Invalid event dates or duplicate booking or invoice'; END IF;

    FOR b IN SELECT value FROM jsonb_array_elements(event->'bookings') LOOP
        IF jsonb_typeof(b) IS DISTINCT FROM 'object'
           OR b-ARRAY['id','kind','date','currency','cancelled','service','provider','reference','quotedCents','invoice','payments']<>'{}'
           OR coalesce(b->>'kind','') NOT IN ('room','meal','staff','transport','vendor')
           OR coalesce(b->>'currency','') !~ '^[A-Z]{3}$'
           OR jsonb_typeof(b->'cancelled') IS DISTINCT FROM 'boolean'
           OR jsonb_typeof(b->'payments') IS DISTINCT FROM 'array'
           OR NOT (webos_expense.event_text(b->'service') AND webos_expense.event_text(b->'provider')
               AND webos_expense.event_text(b->'reference'))
        THEN RAISE EXCEPTION 'Invalid event booking details'; END IF;
        booked:=webos_expense.civil_day(b->>'date');
        IF booked NOT BETWEEN lo AND hi THEN RAISE EXCEPTION 'Booking is outside the event dates'; END IF;
        currency:=b->>'currency';
        quote:=webos_expense.event_cents(b->'quotedCents',currency,0);
        invoice:=b->'invoice';
        actual:=0;
        IF invoice IS DISTINCT FROM 'null' THEN
            IF jsonb_typeof(invoice) IS DISTINCT FROM 'object' OR invoice-ARRAY['expenseId','reference']<>'{}'
               OR NOT webos_expense.event_text(invoice->'reference')
            THEN RAISE EXCEPTION 'Invalid final invoice reference'; END IF;
            SELECT e INTO expense FROM jsonb_array_elements(expenses) e WHERE e->>'id'=invoice->>'expenseId';
            IF NOT FOUND OR expense->>'currency' IS DISTINCT FROM currency
            THEN RAISE EXCEPTION 'The final invoice must belong to this report and booking currency'; END IF;
            actual:=webos_expense.minor_units(expense->'amount',currency);
            IF actual<=0 THEN RAISE EXCEPTION 'The final invoice requires a positive amount'; END IF;
        END IF;

        IF EXISTS(SELECT FROM jsonb_array_elements(b->'payments') x GROUP BY x->>'id'
            HAVING count(*)>1 OR coalesce(x->>'id','') !~ '^[A-Za-z0-9_-]{1,128}$')
           OR EXISTS(SELECT FROM jsonb_array_elements(b->'payments') x GROUP BY x->>'reference' HAVING count(*)>1)
        THEN RAISE EXCEPTION 'Duplicate or invalid booking payment reference'; END IF;
        net:=0; deposits:=0;
        FOR p IN SELECT value FROM jsonb_array_elements(b->'payments') LOOP
            IF jsonb_typeof(p) IS DISTINCT FROM 'object' OR p-ARRAY['id','kind','date','reference','cents']<>'{}'
               OR coalesce(p->>'kind','') NOT IN ('deposit','balance','refund')
               OR (p->>'kind'='balance' AND invoice='null') OR NOT webos_expense.event_text(p->'reference')
            THEN RAISE EXCEPTION 'Invalid booking payment'; END IF;
            PERFORM webos_expense.civil_day(p->>'date');
            cents:=webos_expense.event_cents(p->'cents',currency,1);
            net:=net+CASE WHEN p->>'kind'='refund' THEN -cents ELSE cents END;
            IF p->>'kind'='deposit' THEN deposits:=deposits+cents; END IF;
            IF net NOT BETWEEN 0 AND 9007199254740991 OR deposits>9007199254740991
            THEN RAISE EXCEPTION 'Booking payments are out of range'; END IF;
        END LOOP;
        IF (state<>'draft' AND actual=0 AND (net>0 OR (quote>0 AND NOT (b->>'cancelled')::boolean)))
           OR (state='submitted' AND net>actual) OR (state='reimbursed' AND net<>actual) THEN
            RAISE EXCEPTION 'Reconcile the final invoices and payments for this event';
        END IF;
    END LOOP;
    IF state<>'draft' AND EXISTS(
        SELECT FROM jsonb_array_elements(expenses) e WHERE NOT EXISTS(
            SELECT FROM jsonb_array_elements(event->'bookings') x WHERE x#>>'{invoice,expenseId}'=e->>'id')
    ) THEN RAISE EXCEPTION 'Link every expense in the event report to its booking'; END IF;
END;
$$;

ALTER FUNCTION webos_expense.valid_book(jsonb) RENAME TO valid_expense_book;
CREATE FUNCTION webos_expense.valid_book(doc jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE r jsonb; expenses jsonb;
BEGIN
    PERFORM webos_expense.valid_expense_book(doc);
    FOR r IN SELECT value FROM webos_expense.reports(doc) value WHERE value?'event' LOOP
        SELECT coalesce(jsonb_agg(e.body),'[]') INTO expenses
        FROM webos_expense.live_expenses(doc) e WHERE e.body->>'reportId'=r->>'id';
        PERFORM webos_expense.validate_event(r->'event',expenses,coalesce(r->>'status','draft'));
        IF r->>'status'='reimbursed' AND r#>'{settlement,event}' IS DISTINCT FROM r->'event'
        THEN RAISE EXCEPTION 'The settled event must preserve the accepted bookings and payments'; END IF;
    END LOOP;
    PERFORM webos_expense.validate_event(a.revision->'event',a.revision->'expenses','reimbursed')
    FROM webos_expense.archived(doc) a WHERE a.revision?'event';
END;
$$;

ALTER FUNCTION webos_expense.protect_history(jsonb,jsonb) RENAME TO protect_expense_history;
CREATE FUNCTION webos_expense.protect_history(prior jsonb,candidate jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE old_report jsonb; revised jsonb; existing jsonb; current_booking jsonb; locked boolean;
BEGIN
    PERFORM webos_expense.protect_expense_history(prior,candidate);
    FOR old_report IN SELECT value FROM webos_expense.reports(prior) value WHERE value?'event' LOOP
        SELECT value INTO revised FROM webos_expense.reports(candidate) value WHERE value->>'id'=old_report->>'id';
        IF revised IS NULL AND EXISTS(SELECT FROM jsonb_array_elements(old_report#>'{event,bookings}') b
                                    WHERE b->'invoice'<>'null' OR jsonb_array_length(b->'payments')>0)
        THEN RAISE EXCEPTION 'Keep the event with its accepted invoices and payments' USING ERRCODE='WF409'; END IF;
        IF revised IS NULL OR coalesce(revised->>'revision','1')<>coalesce(old_report->>'revision','1') THEN CONTINUE; END IF;
        IF revised->'event' IS NULL
        THEN RAISE EXCEPTION 'Keep the event record with its report' USING ERRCODE='WF409'; END IF;
        locked:=old_report->>'status' IN ('submitted','approved','reimbursed') AND revised->>'status'<>'draft';
        IF locked AND (
            (revised->'event')-'bookings' IS DISTINCT FROM (old_report->'event')-'bookings'
            OR jsonb_array_length(revised#>'{event,bookings}')<>jsonb_array_length(old_report#>'{event,bookings}')
        ) THEN RAISE EXCEPTION 'Only a draft permits changing event bookings' USING ERRCODE='WF409'; END IF;
        FOR existing IN SELECT value FROM jsonb_array_elements(old_report#>'{event,bookings}') LOOP
            SELECT value INTO current_booking FROM jsonb_array_elements(revised#>'{event,bookings}')
            WHERE value->>'id'=existing->>'id';
            IF locked AND current_booking-'payments' IS DISTINCT FROM existing-'payments' THEN
                RAISE EXCEPTION 'Only a draft permits changing event bookings' USING ERRCODE='WF409';
            END IF;
            IF old_report->>'status' IN ('submitted','reimbursed') AND revised->>'status'<>'draft'
               AND current_booking->'payments' IS DISTINCT FROM existing->'payments' THEN
                RAISE EXCEPTION 'Payment entry is locked for this event' USING ERRCODE='WF409';
            END IF;
            IF EXISTS(SELECT FROM jsonb_array_elements(existing->'payments') WITH ORDINALITY p(value,position)
                      WHERE p.value IS DISTINCT FROM current_booking->'payments'->((p.position-1)::integer))
               OR (jsonb_array_length(existing->'payments')>0
                   AND current_booking->>'currency' IS DISTINCT FROM existing->>'currency') THEN
                RAISE EXCEPTION 'Accepted event payments cannot be changed or erased' USING ERRCODE='WF409';
            END IF;
        END LOOP;
    END LOOP;
END;
$$;

REVOKE ALL ON FUNCTION webos_expense.event_text(jsonb),webos_expense.event_cents(jsonb,text,bigint),
    webos_expense.validate_event(jsonb,jsonb,text),webos_expense.valid_book(jsonb),
    webos_expense.protect_history(jsonb,jsonb) FROM PUBLIC;

COMMIT;
