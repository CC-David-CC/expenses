BEGIN;
CREATE SCHEMA webos_expense;

-- A structural member has independently versioned position and scalar
-- value. Array members with stable IDs retain their path when reordered.
CREATE TABLE webos_expense.field_fact (
    subject text, item uuid, path text[] CHECK(cardinality(path)<=24 AND octet_length(path::text)<=1050),
    since bigint, until bigint, slot integer CHECK(slot>0),
    kind text NOT NULL CHECK(kind IN ('object','array','scalar','date','money','match')),
    value jsonb, day date, minor bigint,
    PRIMARY KEY(subject,item,path,since),
    FOREIGN KEY(subject,item) REFERENCES webos_files.item,
    FOREIGN KEY(subject,item,since) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(subject,item,until) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    CHECK(until>since),
    CHECK(CASE WHEN kind='scalar' THEN value IS NOT NULL AND jsonb_typeof(value) IN ('string','number','boolean','null')
        ELSE value IS NULL END),
    CHECK((kind='date')=(day IS NOT NULL)),
    CHECK((kind='money')=(minor IS NOT NULL) AND minor BETWEEN -9007199254740991 AND 9007199254740991)
);
CREATE UNIQUE INDEX expense_current_field ON webos_expense.field_fact(subject,item,path) WHERE until IS NULL;

-- Both directions in the portable document describe this single relationship.
CREATE TABLE webos_expense.statement_match (
    subject text, item uuid, statement_id text, expense_id text NOT NULL, since bigint, until bigint,
    PRIMARY KEY(subject,item,statement_id,since),
    FOREIGN KEY(subject,item) REFERENCES webos_files.item,
    FOREIGN KEY(subject,item,since) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(subject,item,until) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    CHECK(until>since)
);
CREATE UNIQUE INDEX expense_current_statement_match ON webos_expense.statement_match(subject,item,statement_id) WHERE until IS NULL;
CREATE UNIQUE INDEX expense_current_expense_match ON webos_expense.statement_match(subject,item,expense_id) WHERE until IS NULL;

-- The bytes belong to the first accepted use of the receipt path. Presence
-- in later editions is separate, so deleting a current row cannot remove the original.
CREATE TABLE webos_expense.receipt (
    subject text, item uuid, path text CHECK(octet_length(path)<=250), digest text NOT NULL REFERENCES webos_files.content,
    PRIMARY KEY(subject,item,path),
    FOREIGN KEY(subject,item) REFERENCES webos_files.item
);
CREATE TABLE webos_expense.receipt_period (
    subject text, item uuid, path text, since bigint, until bigint,
    PRIMARY KEY(subject,item,path,since),
    FOREIGN KEY(subject,item,path) REFERENCES webos_expense.receipt,
    FOREIGN KEY(subject,item,since) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    FOREIGN KEY(subject,item,until) REFERENCES webos_files.revision(subject,id,ordinal) DEFERRABLE INITIALLY DEFERRED,
    CHECK(until>since)
);
CREATE UNIQUE INDEX expense_current_receipt ON webos_expense.receipt_period(subject,item,path) WHERE until IS NULL;
ALTER TABLE webos_expense.field_fact ENABLE ROW LEVEL SECURITY;
ALTER TABLE webos_expense.statement_match ENABLE ROW LEVEL SECURITY;
ALTER TABLE webos_expense.receipt ENABLE ROW LEVEL SECURITY;
ALTER TABLE webos_expense.receipt_period ENABLE ROW LEVEL SECURITY;

CREATE FUNCTION webos_expense.civil_day(raw text) RETURNS date
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
BEGIN
    IF raw IS NULL OR raw !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' OR left(raw,4)='0000' THEN
        RAISE EXCEPTION 'Invalid expense calendar day';
    END IF;
    RETURN raw::date;
END;
$$;

CREATE FUNCTION webos_expense.minor_units(raw jsonb,currency text DEFAULT NULL) RETURNS bigint
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
DECLARE scaled numeric;
BEGIN
    IF jsonb_typeof(raw) IS DISTINCT FROM 'number' THEN RAISE EXCEPTION 'Expense amount must be numeric'; END IF;
    scaled:=(raw#>>'{}')::numeric*100;
    IF scaled<>trunc(scaled) OR abs(scaled)>9007199254740991
       OR (currency=ANY(ARRAY['JPY','KRW','CLP','VND']) AND mod(scaled,100)<>0) THEN
        RAISE EXCEPTION 'Expenses require exact supported minor units';
    END IF;
    RETURN scaled::bigint;
END;
$$;

CREATE FUNCTION webos_expense.live_expenses(doc jsonb) RETURNS TABLE(month text,body jsonb)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT m.key,e FROM jsonb_each(doc#>'{backup,expenses}') m
    CROSS JOIN LATERAL jsonb_array_elements(m.value) e
$$;

CREATE FUNCTION webos_expense.reports(doc jsonb) RETURNS SETOF jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT value FROM jsonb_array_elements(doc#>'{backup,reports}')
$$;

CREATE FUNCTION webos_expense.archived(doc jsonb) RETURNS TABLE(report text,revision jsonb)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT r->>'id',v FROM webos_expense.reports(doc) r
    CROSS JOIN LATERAL jsonb_array_elements(coalesce(r->'revisions','[]')) v
    UNION ALL SELECT r->>'id',r->'settlement' FROM webos_expense.reports(doc) r
    WHERE jsonb_typeof(r->'settlement')='object'
$$;

CREATE FUNCTION webos_expense.expense_amounts(e jsonb) RETURNS void
LANGUAGE plpgsql IMMUTABLE SET search_path=pg_catalog AS $$
BEGIN
    IF jsonb_typeof(e) IS DISTINCT FROM 'object' OR coalesce(e->>'id','') !~ '^[A-Za-z0-9_-]{1,128}$'
       OR coalesce(e->>'currency','') !~ '^[A-Z]{3}$' THEN
        RAISE EXCEPTION 'Invalid expense identity or currency';
    END IF;
    PERFORM webos_expense.civil_day(e->>'date');
    PERFORM webos_expense.minor_units(e->'amount',e->>'currency');
    IF nullif(e->'tax','null') IS NOT NULL THEN
        PERFORM webos_expense.minor_units(e->'tax',e->>'currency');
    END IF;
END;
$$;

CREATE FUNCTION webos_expense.same_expense(e jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    SELECT e-ARRAY['reconciled','reconciledAt','statementLineId','updatedAt']
$$;

CREATE FUNCTION webos_expense.valid_book(doc jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE report_row jsonb; settled_row jsonb; member jsonb; state text; edition integer; step bigint;
BEGIN
    IF doc->'app' IS DISTINCT FROM '"expenses"' OR doc->'version' IS DISTINCT FROM '1'
        OR doc#>'{backup,app}' IS DISTINCT FROM '"expenses"' OR doc#>'{backup,version}' IS DISTINCT FROM '1'
        OR (doc ? 'projectId' AND (jsonb_typeof(doc->'projectId')<>'string' OR (doc->>'projectId') !~ '^[A-Za-z0-9_-]{1,128}$'))
        OR EXISTS(SELECT FROM unnest(ARRAY['settings','expenses']) a WHERE jsonb_typeof(doc#>ARRAY['backup',a]) IS DISTINCT FROM 'object')
        OR EXISTS(SELECT FROM unnest(ARRAY['reports','statements','categories']) a WHERE jsonb_typeof(doc#>ARRAY['backup',a]) IS DISTINCT FROM 'array')
        OR jsonb_typeof(doc->'files') IS DISTINCT FROM 'object' OR jsonb_typeof(doc->'receiptSizes') IS DISTINCT FROM 'object'
    THEN RAISE EXCEPTION 'Invalid local Expenses book'; END IF;
    IF EXISTS(SELECT FROM jsonb_each(doc#>'{backup,expenses}') m WHERE m.key !~ '^[0-9]{4}-(0[1-9]|1[0-2])$'
          OR left(m.key,4)='0000' OR jsonb_typeof(m.value)<>'array')
       OR EXISTS(SELECT FROM webos_expense.live_expenses(doc) e GROUP BY e.body->>'id' HAVING count(*)>1)
       OR EXISTS(SELECT FROM unnest(ARRAY['reports','statements','categories']) label
            CROSS JOIN LATERAL jsonb_array_elements(doc#>ARRAY['backup',label]) v
            GROUP BY label,v->>'id' HAVING count(*)>1 OR coalesce(v->>'id','') !~ '^[A-Za-z0-9_-]{1,128}$') THEN
        RAISE EXCEPTION 'Invalid month or duplicate expense identity';
    END IF;
    FOR report_row IN SELECT * FROM webos_expense.reports(doc) LOOP
        state:=coalesce(report_row->>'status','draft');
        edition:=coalesce((report_row->>'revision')::integer,1);
        IF coalesce(btrim(report_row->>'title'),'')='' OR state NOT IN ('draft','submitted','approved','reimbursed')
          OR edition<>1+jsonb_array_length(coalesce(report_row->'revisions','[]'))
          OR (report_row ? 'revision' AND state='reimbursed' AND jsonb_typeof(report_row->'settlement') IS DISTINCT FROM 'object')
          OR (jsonb_typeof(report_row->'settlement')='object' AND (state<>'reimbursed'
                     OR report_row#>'{settlement,revision}' IS DISTINCT FROM to_jsonb(edition))) THEN
            RAISE EXCEPTION 'Invalid report state or settlement revision';
        END IF;
        FOR settled_row,step IN SELECT v,n FROM jsonb_array_elements(coalesce(report_row->'revisions','[]')) WITH ORDINALITY e(v,n) LOOP
            IF settled_row->'revision' IS DISTINCT FROM to_jsonb(step) OR length(btrim(coalesce(settled_row->>'reason',''))) NOT BETWEEN 1 AND 500
                OR coalesce((settled_row->>'correctedAt')::bigint,0)<coalesce((settled_row->>'reimbursedAt')::bigint,1) THEN
                RAISE EXCEPTION 'Invalid correction archive';
            END IF;
        END LOOP;
    END LOOP;
    FOR settled_row IN SELECT value FROM webos_expense.reports(doc) value UNION ALL SELECT revision FROM webos_expense.archived(doc) LOOP
        IF (settled_row->>'location' IS NULL)<>(settled_row->>'timeZone' IS NULL)
            OR (settled_row->>'location' IS NOT NULL AND (length(btrim(settled_row->>'location')) NOT BETWEEN 1 AND 80
                OR btrim(settled_row->>'location')<>settled_row->>'location' OR NOT EXISTS(SELECT FROM pg_timezone_names WHERE name=settled_row->>'timeZone'))) THEN
            RAISE EXCEPTION 'Invalid expense location or time zone';
        END IF;
    END LOOP;
    IF EXISTS(SELECT FROM webos_expense.archived(doc) a WHERE
        coalesce(btrim(a.revision->>'title'),'')='' OR coalesce((a.revision->>'reimbursedAt')::bigint,0)<=0
        OR jsonb_typeof(a.revision->'expenses') IS DISTINCT FROM 'array'
        OR jsonb_typeof(a.revision->'categories') IS DISTINCT FROM 'array'
        OR EXISTS(SELECT FROM jsonb_array_elements(a.revision->'expenses') e
                 GROUP BY e->>'id' HAVING count(*)>1)
        OR EXISTS(SELECT FROM jsonb_array_elements(a.revision->'categories') e
                 GROUP BY e->>'id' HAVING count(*)>1 OR coalesce(e->>'id','') !~ '^[A-Za-z0-9_-]{1,128}$')
        OR EXISTS(SELECT FROM jsonb_array_elements(a.revision->'expenses') e WHERE e->>'reportId' IS DISTINCT FROM a.report)) THEN
        RAISE EXCEPTION 'Invalid archived expense report';
    END IF;
    FOR member IN SELECT e.body FROM webos_expense.live_expenses(doc) e
        UNION ALL SELECT e FROM webos_expense.archived(doc) a CROSS JOIN LATERAL jsonb_array_elements(a.revision->'expenses') e
    LOOP
        PERFORM webos_expense.expense_amounts(member);
    END LOOP;
    PERFORM webos_expense.civil_day(v->>'date') FROM jsonb_array_elements(doc#>'{backup,statements}') v;
    PERFORM webos_expense.minor_units(v->'amount',v->>'currency') FROM jsonb_array_elements(doc#>'{backup,statements}') v;

    IF EXISTS(SELECT FROM webos_expense.live_expenses(doc) e
         WHERE e.month<>left(e.body->>'date',7) OR (nullif(e.body->>'reportId','') IS NOT NULL AND NOT EXISTS(
            SELECT FROM webos_expense.reports(doc) r WHERE r->>'id'=e.body->>'reportId')))
       OR EXISTS (
         WITH pairs AS (
           SELECT r->>'id' AS id,r->'settlement' AS settled FROM webos_expense.reports(doc) r WHERE jsonb_typeof(r->'settlement')='object'
         )
         SELECT FROM pairs p WHERE
             (SELECT coalesce(jsonb_object_agg(e.body->>'id',webos_expense.same_expense(e.body)),'{}')
                  FROM webos_expense.live_expenses(doc) e WHERE e.body->>'reportId'=p.id)
              IS DISTINCT FROM
             (SELECT coalesce(jsonb_object_agg(e->>'id',webos_expense.same_expense(e)),'{}') FROM jsonb_array_elements(p.settled->'expenses') e))
       OR EXISTS (
         WITH left_side AS (
            SELECT s->>'id' AS statement_id,s->>'matchedExpenseId' AS expense_id
            FROM jsonb_array_elements(doc#>'{backup,statements}') s WHERE nullif(s->>'matchedExpenseId','') IS NOT NULL
         ), right_side AS (
            SELECT e.body->>'statementLineId' AS statement_id,e.body->>'id' AS expense_id
            FROM webos_expense.live_expenses(doc) e WHERE nullif(e.body->>'statementLineId','') IS NOT NULL
         )
         SELECT FROM left_side l FULL JOIN right_side r USING(statement_id,expense_id)
         WHERE l.expense_id IS NULL OR r.expense_id IS NULL)
    THEN RAISE EXCEPTION 'Report members or statement matches do not reconcile'; END IF;
END;
$$;

CREATE FUNCTION webos_expense.protect_history(prior jsonb,candidate jsonb) RETURNS void
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE old_report jsonb; new_report jsonb; old_number integer; new_number integer; old_status text; new_status text;
BEGIN
    FOR old_report IN SELECT * FROM webos_expense.reports(prior) LOOP
        SELECT value INTO new_report FROM webos_expense.reports(candidate) value WHERE value->>'id'=old_report->>'id';
        old_status:=coalesce(old_report->>'status','draft');
        new_status:=coalesce(new_report->>'status','draft');
        old_number:=coalesce((old_report->>'revision')::integer,1);
        new_number:=coalesce((new_report->>'revision')::integer,1);
        IF new_report IS NULL AND old_status='draft' AND old_number=1 THEN CONTINUE; END IF;
        IF new_report IS NULL OR new_number NOT BETWEEN old_number AND old_number+1 OR
           EXISTS(SELECT FROM jsonb_array_elements(coalesce(old_report->'revisions','[]')) WITH ORDINALITY e(v,n)
             WHERE e.v IS DISTINCT FROM new_report->'revisions'->(e.n::integer-1)) THEN
            RAISE EXCEPTION 'The accepted expense report history is immutable' USING ERRCODE='WF409';
        END IF;
        IF old_status='reimbursed' AND jsonb_typeof(old_report->'settlement')='object' THEN
            IF (new_number=old_number AND (new_report->'settlement' IS DISTINCT FROM old_report->'settlement'
                       OR new_report->>'status'<>'reimbursed'))
                OR (new_number=old_number+1 AND
                     (new_report->'revisions'->(old_number-1))-ARRAY['reason','correctedAt'] IS DISTINCT FROM old_report->'settlement') THEN
                RAISE EXCEPTION 'Correct a settled report through a new revision' USING ERRCODE='WF409';
            END IF;
        ELSIF new_number<>old_number THEN
            RAISE EXCEPTION 'Only a settled report can start another revision' USING ERRCODE='WF409';
        END IF;
        IF old_status='approved' AND (new_status NOT IN ('approved','reimbursed') OR
            new_report->'approvedAt' IS DISTINCT FROM old_report->'approvedAt' OR
            new_report->'submittedAt' IS DISTINCT FROM old_report->'submittedAt') THEN
            RAISE EXCEPTION 'An approved report can only remain approved or settle' USING ERRCODE='WF409';
        END IF;
        IF old_status IN ('submitted','approved') AND new_status<>'draft' AND EXISTS(
          WITH old_members AS (SELECT e.body->>'id' AS id,webos_expense.same_expense(e.body) AS body
               FROM webos_expense.live_expenses(prior) e WHERE e.body->>'reportId'=old_report->>'id'),
               new_members AS (SELECT e.body->>'id' AS id,webos_expense.same_expense(e.body) AS body
               FROM webos_expense.live_expenses(candidate) e WHERE e.body->>'reportId'=old_report->>'id')
          SELECT FROM old_members a FULL JOIN new_members b USING(id) WHERE a.body IS DISTINCT FROM b.body)
        THEN RAISE EXCEPTION 'Only a draft permits editing report expense facts' USING ERRCODE='WF409'; END IF;
    END LOOP;
END;
$$;

CREATE FUNCTION webos_expense.fragments(doc jsonb)
RETURNS TABLE(path text[],slot integer,kind text,value jsonb)
LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $$
    WITH RECURSIVE tree(path,slot,data) AS (
        SELECT ARRAY[]::text[],NULL::integer,doc
        UNION ALL
        SELECT t.path||e.key,e.slot,e.data FROM tree t
        CROSS JOIN LATERAL (
            SELECT 'k:'||k,NULL::integer,v
                FROM jsonb_each(CASE WHEN jsonb_typeof(t.data)='object' THEN t.data ELSE '{}' END) x(k,v)
            UNION ALL
            SELECT CASE
                WHEN v->>'id' ~ '^[A-Za-z0-9_-]{1,128}$' AND count(*) OVER(PARTITION BY v->>'id')=1 THEN 'i:'||(v->>'id')
                WHEN t.path[cardinality(t.path)]='k:revisions' AND v->>'revision' ~ '^[1-9][0-9]*$' THEN 'r:'||(v->>'revision')
                ELSE 'n:'||n::text END,n::integer,v
                FROM jsonb_array_elements(CASE WHEN jsonb_typeof(t.data)='array' THEN t.data ELSE '[]' END) WITH ORDINALITY x(v,n)
        ) e(key,slot,data)
        WHERE cardinality(t.path)<25
    )
    SELECT t.path,t.slot,CASE
        WHEN jsonb_typeof(t.data) IN ('object','array') THEN jsonb_typeof(t.data)
        WHEN t.data<>'null' AND t.data<>'""' AND
            ((cardinality(t.path)=5 AND t.path[2]='k:expenses' AND t.path[5]='k:statementLineId')
              OR (cardinality(t.path)=4 AND t.path[2]='k:statements' AND t.path[4]='k:matchedExpenseId')) THEN 'match'
        WHEN t.path[cardinality(t.path)]='k:date' AND t.data#>>'{}' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' THEN 'date'
        WHEN t.path[cardinality(t.path)]=ANY(ARRAY['k:amount','k:tax']) AND jsonb_typeof(t.data)='number'
            AND t.path[cardinality(t.path)-1] LIKE 'i:%' AND
            (t.path[2] IN ('k:expenses','k:statements') OR t.path[cardinality(t.path)-2]='k:expenses') THEN 'money'
        ELSE 'scalar' END,t.data
    FROM tree t
$$;

CREATE FUNCTION webos_expense.store_matches(who text,file_id uuid,edition bigint,doc jsonb) RETURNS void
LANGUAGE sql SET search_path=pg_catalog AS $$
    WITH proposed AS MATERIALIZED (
        SELECT s->>'id' AS line,s->>'matchedExpenseId' AS expense
        FROM jsonb_array_elements(doc#>'{backup,statements}') s WHERE nullif(s->>'matchedExpenseId','') IS NOT NULL
    ), closed AS (
        UPDATE webos_expense.statement_match m SET until=edition WHERE (m.subject,m.item)=(who,file_id)
          AND m.until IS NULL AND NOT EXISTS(SELECT FROM proposed p WHERE (m.statement_id,m.expense_id)=(p.line,p.expense))
        RETURNING m.statement_id
    )
    INSERT INTO webos_expense.statement_match(subject,item,statement_id,expense_id,since)
    SELECT who,file_id,p.line,p.expense,edition FROM proposed p LEFT JOIN closed x ON x.statement_id=p.line
    WHERE x.statement_id IS NOT NULL OR NOT EXISTS(SELECT FROM webos_expense.statement_match m
        WHERE (m.subject,m.item,m.statement_id)=(who,file_id,p.line) AND m.until IS NULL)
$$;

CREATE FUNCTION webos_expense.store_receipts(who text,file_id uuid,edition bigint,doc jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE ref record; raw bytea; checksum text; included text[]:=ARRAY[]::text[];
BEGIN
    FOR ref IN
        WITH expense_rows AS (
            SELECT body AS e FROM webos_expense.live_expenses(doc)
            UNION ALL
            SELECT e FROM webos_expense.archived(doc) a CROSS JOIN LATERAL jsonb_array_elements(a.revision->'expenses') e
        ), receipt_refs AS (
            SELECT e->>'receiptPath' AS path, min(e->>'id') AS expense,count(DISTINCT e->>'id') AS owners,
                count(DISTINCT jsonb_build_array(e->>'receiptMime')) AS types
            FROM expense_rows WHERE nullif(e->>'receiptPath','') IS NOT NULL GROUP BY 1
        )
        SELECT path,r.expense,r.owners,r.types,p.encoded,s.length FROM receipt_refs r
        FULL JOIN jsonb_each(doc->'files') p(path,encoded) USING(path)
        FULL JOIN jsonb_each(doc->'receiptSizes') s(path,length) USING(path)
    LOOP
        IF ref.owners IS DISTINCT FROM 1::bigint OR ref.types IS DISTINCT FROM 1::bigint
            OR NOT starts_with(ref.path,'expenses-data/receipts/'||ref.expense||'.')
            OR substring(ref.path FROM char_length('expenses-data/receipts/'||ref.expense||'.')+1)
                !~ '^([A-Za-z0-9_-]{1,64}[.])?[A-Za-z0-9_]{1,10}$'
            OR jsonb_typeof(ref.encoded) IS DISTINCT FROM 'string'
            OR jsonb_typeof(ref.length) IS DISTINCT FROM 'number' THEN
            RAISE EXCEPTION 'Missing, unreferenced or unsafe expense receipt';
        END IF;
        raw:=decode(ref.encoded#>>'{}','base64');
        IF octet_length(raw)>10485760 OR ref.length IS DISTINCT FROM to_jsonb(octet_length(raw))
             OR replace(encode(raw,'base64'),chr(10),'') IS DISTINCT FROM ref.encoded#>>'{}' THEN
            RAISE EXCEPTION 'Expense receipt bytes differ from submitted receipt metadata';
        END IF;
        checksum:=encode(sha256(raw),'hex');
        IF EXISTS(SELECT FROM webos_expense.receipt p WHERE (p.subject,p.item,p.path)=(who,file_id,ref.path)
                   AND p.digest<>checksum) THEN
            RAISE EXCEPTION 'A replacement receipt requires a new receipt path' USING ERRCODE='WF409';
        END IF;
        INSERT INTO webos_files.content(bytes) VALUES(raw) ON CONFLICT(digest) DO NOTHING;
        IF NOT EXISTS(SELECT FROM webos_files.content c WHERE c.digest=checksum AND c.bytes=raw) THEN
            RAISE EXCEPTION 'Receipt digest does not identify its original bytes';
        END IF;
        INSERT INTO webos_expense.receipt VALUES(who,file_id,ref.path,checksum) ON CONFLICT DO NOTHING;
        included:=array_append(included,ref.path);
    END LOOP;
    UPDATE webos_expense.receipt_period p SET until=edition WHERE (p.subject,p.item)=(who,file_id) AND p.until IS NULL
       AND NOT p.path=ANY(included);
    INSERT INTO webos_expense.receipt_period(subject,item,path,since)
    SELECT who,file_id,entry.path,edition FROM unnest(included) AS entry(path)
    WHERE NOT EXISTS(SELECT FROM webos_expense.receipt_period p
        WHERE (p.subject,p.item,p.path)=(who,file_id,entry.path) AND p.until IS NULL);
END;
$$;

CREATE FUNCTION webos_expense.read_native(who text,file_id uuid,edition bigint)
RETURNS jsonb LANGUAGE plpgsql STABLE SET search_path=pg_catalog SET jit=off AS $$
DECLARE rows jsonb; layer jsonb:='{}'; depth integer; height integer; files jsonb; sizes jsonb;
BEGIN
    WITH matches AS MATERIALIZED (
        SELECT * FROM webos_expense.statement_match m WHERE (m.subject,m.item)=(who,file_id)
             AND m.since<=edition AND (m.until IS NULL OR m.until>edition)
    )
    SELECT max(cardinality(n.path)),jsonb_agg(jsonb_build_object('path',n.path,'slot',n.slot,'kind',n.kind,'value',
        CASE n.kind WHEN 'date' THEN to_jsonb(to_char(n.day,'YYYY-MM-DD')) WHEN 'money' THEN to_jsonb(n.minor::numeric/100)
        WHEN 'match' THEN CASE WHEN n.path[2]='k:expenses'
             THEN (SELECT to_jsonb(m.statement_id) FROM matches m WHERE m.expense_id=substr(n.path[4],3))
             ELSE (SELECT to_jsonb(m.expense_id) FROM matches m WHERE m.statement_id=substr(n.path[3],3)) END
        ELSE n.value END))
    INTO height,rows FROM webos_expense.field_fact n
    WHERE (n.subject,n.item)=(who,file_id) AND n.since<=edition AND (n.until IS NULL OR n.until>edition);
    IF height IS NULL THEN RAISE EXCEPTION 'Missing accepted Expenses edition'; END IF;
    FOR depth IN REVERSE height..0 LOOP
        WITH nodes AS MATERIALIZED (SELECT * FROM jsonb_to_recordset(rows) AS n(path text[],slot integer,kind text,value jsonb)),
        children AS (
            SELECT n.path[1:depth] AS parent,
                jsonb_object_agg(substr(n.path[depth+1],3),layer->n.path::text) FILTER(WHERE n.slot IS NULL) AS object_members,
                jsonb_agg(layer->n.path::text ORDER BY n.slot) FILTER(WHERE n.slot IS NOT NULL) AS array_members
            FROM nodes n WHERE cardinality(n.path)=depth+1 GROUP BY 1
        )
        SELECT coalesce(jsonb_object_agg(n.path::text,CASE n.kind WHEN 'object' THEN coalesce(c.object_members,'{}')
                 WHEN 'array' THEN coalesce(c.array_members,'[]') ELSE coalesce(n.value,'null') END),'{}')
        INTO layer FROM nodes n LEFT JOIN children c ON c.parent=n.path WHERE cardinality(n.path)=depth;
    END LOOP;
    SELECT coalesce(jsonb_object_agg(f.path,replace(encode(c.bytes,'base64'),chr(10),'')),'{}'),
           coalesce(jsonb_object_agg(f.path,octet_length(c.bytes)),'{}')
    INTO files,sizes FROM webos_expense.receipt_period f JOIN webos_expense.receipt r USING(subject,item,path)
    JOIN webos_files.content c USING(digest)
    WHERE (f.subject,f.item)=(who,file_id) AND f.since<=edition AND (f.until IS NULL OR f.until>edition);
    RETURN (layer->'{}')||jsonb_build_object('files',files,'receiptSizes',sizes);
END;
$$;

CREATE FUNCTION webos_expense.write_native(who text,file_id uuid,edition bigint,doc jsonb)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog SET jit=off AS $$
DECLARE old_doc jsonb;
BEGIN
    PERFORM webos_expense.valid_book(doc);
    IF EXISTS(SELECT FROM webos_expense.field_fact n WHERE (n.subject,n.item,n.path)=(who,file_id,ARRAY[]::text[]) AND n.until IS NULL) THEN
        old_doc:=webos_expense.read_native(who,file_id,edition-1);
        IF old_doc->>'projectId' IS NOT NULL AND old_doc->>'projectId' IS DISTINCT FROM doc->>'projectId' THEN
            RAISE EXCEPTION 'Expenses project identity cannot change';
        END IF;
        PERFORM webos_expense.protect_history(old_doc,doc);
    END IF;
    WITH incoming AS MATERIALIZED (
        SELECT p.path,p.slot,p.kind,CASE WHEN p.kind='scalar' THEN coalesce(p.value,'null') END AS value,
            CASE WHEN p.kind='date' THEN webos_expense.civil_day(p.value#>>'{}') END AS day,
            CASE WHEN p.kind='money' THEN webos_expense.minor_units(p.value) END AS minor
        FROM webos_expense.fragments(doc-ARRAY['files','receiptSizes']) p
    ), ended AS (
        UPDATE webos_expense.field_fact n SET until=edition
        WHERE (n.subject,n.item)=(who,file_id) AND n.until IS NULL AND NOT EXISTS(
            SELECT FROM incoming p WHERE p.path=n.path AND (n.slot,n.kind,n.value,n.day,n.minor)
                IS NOT DISTINCT FROM (p.slot,p.kind,p.value,p.day,p.minor))
        RETURNING n.path
    )
    INSERT INTO webos_expense.field_fact(subject,item,path,since,slot,kind,value,day,minor)
    SELECT who,file_id,p.path,edition,p.slot,p.kind,p.value,p.day,p.minor
    FROM incoming p LEFT JOIN ended e USING(path) WHERE e.path IS NOT NULL OR NOT EXISTS(
        SELECT FROM webos_expense.field_fact n WHERE (n.subject,n.item,n.path)=(who,file_id,p.path) AND n.until IS NULL);
    PERFORM webos_expense.store_matches(who,file_id,edition,doc);
    PERFORM webos_expense.store_receipts(who,file_id,edition,doc);
EXCEPTION WHEN data_exception OR integrity_constraint_violation OR raise_exception THEN
    RAISE EXCEPTION 'Invalid Expenses book (%).',SQLERRM USING ERRCODE='22023';
END;
$$;

CREATE FUNCTION webos_expense.protect_shared_decisions() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE prior jsonb; candidate jsonb;
BEGIN
    IF NEW.codec='expenses/1-json-1' AND NEW.actor<>NEW.subject THEN
        prior:=webos_expense.read_native(NEW.subject,NEW.id,NEW.ordinal-1);
        candidate:=webos_expense.read_native(NEW.subject,NEW.id,NEW.ordinal);
        IF EXISTS(
            SELECT FROM webos_expense.reports(candidate) n
            LEFT JOIN webos_expense.reports(prior) p ON p->>'id'=n->>'id'
            WHERE (n->>'status' IN ('approved','reimbursed') OR p->>'status' IN ('approved','reimbursed')
                OR n->>'revision' IS DISTINCT FROM coalesce(p->>'revision','1'))
            AND n IS DISTINCT FROM p) THEN
            RAISE EXCEPTION 'Only the report owner can approve, settle or correct an expense report' USING ERRCODE='42501';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER z_expense_shared_decisions AFTER INSERT ON webos_files.revision
    FOR EACH ROW EXECUTE FUNCTION webos_expense.protect_shared_decisions();

CREATE VIEW webos_expense.native_editions AS
    SELECT r.subject AS owner_subject,r.id AS item,r.ordinal,n.value#>>'{}' AS document_key
    FROM webos_files.revision r JOIN webos_expense.field_fact n ON (n.subject,n.item,n.path)=(r.subject,r.id,ARRAY['k:projectId'])
        AND n.since<=r.ordinal AND (n.until IS NULL OR n.until>r.ordinal)
    WHERE r.codec='expenses/1-json-1';
INSERT INTO webos_files.project_codec VALUES('expenses/1-json-1','expenses','webos_expense','write_native','read_native');
INSERT INTO webos_files.project_extension VALUES('.expensebook','expenses/1-json-1');
INSERT INTO webos_teams.document_format VALUES('expenses','.expensebook','webos_expense.native_editions'::regclass);
INSERT INTO webos_teams.command VALUES('expenses','expenses.read-project'),('expenses','expenses.edit-project');
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA webos_expense FROM PUBLIC;
COMMIT;
