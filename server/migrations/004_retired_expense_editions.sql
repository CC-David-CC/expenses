BEGIN;

-- Work from the normalized facts and receipt paths without reading attachment
-- bytes. Each receipt path fixes its original digest in this project.
CREATE FUNCTION webos_expense.financial_evidence(who text,file_id uuid,edition bigint)
RETURNS text LANGUAGE sql STABLE SET search_path=pg_catalog SET jit=off AS $$
    WITH facts AS MATERIALIZED (
        SELECT n.path,n.slot,n.kind,n.value,n.day,n.minor
        FROM webos_expense.field_fact n
        WHERE (n.subject,n.item)=(who,file_id) AND n.since<=edition
          AND (n.until IS NULL OR edition<n.until)
    ), approved AS (
        SELECT f.path[1:3] AS path,substr(f.path[3],3) AS report
        FROM facts f
        WHERE f.path[1:2]=ARRAY['k:backup','k:reports'] AND cardinality(f.path)=4
          AND f.path[4]='k:status' AND f.value IN ('"approved"'::jsonb,'"reimbursed"'::jsonb)
    ), claimed AS (
        SELECT f.path[1:4] AS path,substr(f.path[4],3) AS expense
        FROM facts f JOIN approved a ON to_jsonb(a.report)=f.value
        WHERE f.path[1:2]=ARRAY['k:backup','k:expenses'] AND cardinality(f.path)=5 AND f.path[5]='k:reportId'
    ), matches AS (
        SELECT m.statement_id,m.expense_id FROM webos_expense.statement_match m JOIN claimed c ON c.expense=m.expense_id
        WHERE (m.subject,m.item)=(who,file_id) AND m.since<=edition AND (m.until IS NULL OR edition<m.until)
    ), evidence AS (
        SELECT f.path,
               CASE WHEN (f.path[2]='k:expenses' AND cardinality(f.path)=4)
                      OR (f.path[2] IN ('k:reports','k:statements') AND cardinality(f.path)=3)
                    THEN NULL ELSE f.slot END AS slot,
               f.kind,f.value,f.day,f.minor
        FROM facts f
        WHERE EXISTS(SELECT FROM approved a WHERE a.path=f.path[1:3])
           OR EXISTS(SELECT FROM claimed c WHERE c.path=f.path[1:4])
           OR (f.path[1:2]=ARRAY['k:backup','k:reports'] AND f.path[4]='k:revisions' AND cardinality(f.path)>4)
           OR (f.path[1:2]=ARRAY['k:backup','k:statements']
                AND EXISTS(SELECT FROM matches m WHERE f.path[3]='i:'||m.statement_id))
    ), combined AS (
        SELECT
            (SELECT jsonb_agg(jsonb_build_array(e.path,e.slot,e.kind,e.value,e.day,e.minor) ORDER BY e.path)
             FROM evidence e) AS facts,
            (SELECT jsonb_object_agg(m.statement_id,m.expense_id) FROM matches m) AS matches
    )
    SELECT encode(sha256(convert_to(jsonb_build_array(facts,matches)::text,'UTF8')),'hex')
    FROM combined WHERE facts IS NOT NULL
$$;
REVOKE ALL ON FUNCTION webos_expense.financial_evidence(text,uuid,bigint) FROM PUBLIC;

CREATE VIEW webos_expense.receipt_editions AS
WITH boundaries AS (
    SELECT r.subject,r.id AS item,r.ordinal,webos_expense.financial_evidence(r.subject,r.id,r.ordinal) AS evidence,
           lag(webos_expense.financial_evidence(r.subject,r.id,r.ordinal)) OVER (
               PARTITION BY r.subject,r.id ORDER BY r.ordinal) AS previous
    FROM webos_files.revision r WHERE r.codec='expenses/1-json-1'
)
SELECT subject,item,ordinal FROM boundaries WHERE evidence IS DISTINCT FROM previous
UNION
SELECT p.owner_subject,p.item,e.ordinal
FROM webos_teams.project p
JOIN webos_accounting.route r ON (r.business,r.source_project,r.purpose)=(p.business,p.project,'expense')
JOIN webos_accounting.event e USING(route)
WHERE p.kind='expenses';
REVOKE ALL ON webos_expense.receipt_editions FROM PUBLIC;

-- Files removes an unprotected binding before calling the app's private
-- cleanup. Release its unused route first, in that same transaction.
CREATE FUNCTION webos_expense.release_unused_ledger_route() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
DECLARE routes uuid[];
BEGIN
    IF NOT EXISTS(SELECT FROM webos_files.retired_home h WHERE h.subject=OLD.owner_subject) THEN
        RETURN OLD;
    END IF;
    SELECT array_agg(r.route) INTO routes FROM webos_accounting.route r
    WHERE (r.business,r.source_project,r.purpose)=(OLD.business,OLD.project,'expense')
      AND NOT EXISTS(SELECT FROM webos_accounting.event e WHERE e.route=r.route)
      AND NOT EXISTS(SELECT FROM webos_accounting.source_decision d WHERE d.route=r.route);
    DELETE FROM webos_accounting.account_mapping WHERE route=ANY(routes);
    DELETE FROM webos_accounting.route WHERE route=ANY(routes);
    RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION webos_expense.release_unused_ledger_route() FROM PUBLIC;
CREATE TRIGGER release_unused_expense_ledger_route BEFORE DELETE ON webos_teams.project
FOR EACH ROW WHEN (OLD.kind='expenses') EXECUTE FUNCTION webos_expense.release_unused_ledger_route();

CREATE FUNCTION webos_expense.purge_unreferenced_editions(who text,file_id uuid,protected bigint[])
RETURNS TABLE(ordinals bigint[],attachments text[],pending boolean)
LANGUAGE plpgsql SET search_path=pg_catalog SET jit=off AS $$
BEGIN
    IF NOT EXISTS(SELECT FROM webos_files.retired_home h WHERE h.subject=who) THEN
        RAISE EXCEPTION 'Expense cleanup requires a retired Files home' USING ERRCODE='42501';
    END IF;
    IF cardinality(protected)=0 THEN
        DELETE FROM webos_expense.accounting_origin o WHERE (o.owner_subject,o.item)=(who,file_id)
          AND NOT EXISTS(SELECT FROM webos_teams.project p JOIN webos_accounting.route r
                ON (r.business,r.source_project)=(p.business,p.project)
                WHERE (p.business,p.owner_subject,p.item)=(o.business,o.owner_subject,o.item));
    END IF;

    SELECT array_agg(r.ordinal ORDER BY r.ordinal) INTO ordinals FROM webos_files.revision r
    WHERE (r.subject,r.id)=(who,file_id) AND NOT r.ordinal=ANY(protected);
    pending:=false;
    IF ordinals IS NULL THEN RETURN NEXT; RETURN; END IF;

    PERFORM webos_files.prune_temporal_periods('webos_expense.field_fact',who,file_id,protected);
    PERFORM webos_files.prune_temporal_periods('webos_expense.statement_match',who,file_id,protected);
    PERFORM webos_files.prune_temporal_periods('webos_expense.receipt_period',who,file_id,protected);
    WITH removed AS (
        DELETE FROM webos_expense.receipt r
        WHERE (r.subject,r.item)=(who,file_id) AND NOT EXISTS(
            SELECT FROM webos_expense.receipt_period p WHERE (p.subject,p.item,p.path)=(r.subject,r.item,r.path))
        RETURNING r.digest
    )
    SELECT array_agg(DISTINCT digest) INTO attachments FROM removed;
    RETURN NEXT;
END;
$$;

CREATE FUNCTION webos_expense.purge_private_project(who text,file_id uuid) RETURNS text[]
LANGUAGE plpgsql SET search_path=pg_catalog AS $$
BEGIN
    IF EXISTS(SELECT FROM webos_expense.receipt_editions d WHERE (d.subject,d.item)=(who,file_id)) THEN
        RAISE EXCEPTION 'Accepted Expense evidence must be retained' USING ERRCODE='23503';
    END IF;
    RETURN (SELECT r.attachments FROM webos_expense.purge_unreferenced_editions(who,file_id,'{}') r);
END;
$$;
REVOKE ALL ON FUNCTION webos_expense.purge_unreferenced_editions(text,uuid,bigint[]),
    webos_expense.purge_private_project(text,uuid) FROM PUBLIC;
INSERT INTO webos_files.private_project_cleanup(app,function_schema,function_name,edition_function,receipt_editions,capture_full_project)
VALUES('expenses','webos_expense','purge_private_project','purge_unreferenced_editions','webos_expense.receipt_editions',false);

COMMIT;
