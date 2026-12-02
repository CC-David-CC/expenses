"""Expense-book replay through the non-owner WebOS Files database role."""
from contextlib import contextmanager
from copy import deepcopy
from hashlib import sha256
import base64
import json
import secrets
import time
from uuid import uuid4

import psycopg


def replay(database, starter, final, accounting=None, *, catalog=False, ledger_catalog=False,
           retirement=False, migration=None):
    if retirement:
        expected_database, migrations = (('webos_qa_retired_accounting_package01',236) if migration else
                                         ('webos_qa_retired_expenses_package01',237))
        if database != expected_database:
            raise ValueError('Use the isolated Expenses retirement restore')
    elif not database.startswith('webos_qa_expenses'):
        raise ValueError('Use an isolated Expenses database')
    checks=[]
    with psycopg.connect(dbname=database) as db:
        sql=db.execute
        sql("SET LOCAL statement_timeout='65s'")
        if retirement:
            assert sql('SELECT count(*) FROM webos_release.migration').fetchone()==(migrations,)
            if migration:
                sql('SET LOCAL ROLE webos_live_migrator')
                sql(migration)
                sql('RESET ROLE')

        def one(query,*args):
            return sql(query,args).fetchone()[0]

        epochs=sql('SELECT t.epoch::text,a.epoch::text FROM webos_files.tree_authority t '
                   'CROSS JOIN webos_files.admission_authority a').fetchone()

        def check(label,result):
            assert result,label
            checks.append(label)

        def account(*previews):
            subject,sid='user:'+str(uuid4()),str(uuid4())
            x,y=(secrets.token_urlsafe(32) for _ in range(2))
            sql('INSERT INTO webos_identity.account(subject,username,password_hash,created) VALUES(%s,%s,%s,1)',
                (subject,'qaexpense'+uuid4().hex[:12],'unusable'))
            sql('INSERT INTO webos_identity.registered_session VALUES(%s,%s,%s,0,%s,%s,%s)',
                (secrets.token_urlsafe(32),sid,subject,int(time.time())+1600,x,y))
            if not retirement:
                sql('INSERT INTO webos_teams.enrolled VALUES(%s)',(subject,))
                for app in previews:
                    sql('INSERT INTO webos_files.app_preview VALUES(%s,%s)',(app,subject))
            return subject,sid,x,y,*epochs

        @contextmanager
        def session(identity, ready=True):
            with db.transaction():
                sql('SET LOCAL ROLE webos_live_files')
                assert sql('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user').fetchone()==(False,False)
                for key,value in zip(('subject','session','key_x','key_y','tree_epoch','admission_epoch'),identity,strict=True):
                    sql('SELECT set_config(%s,%s,true)',('webos_files.'+key,value))
                if ready and sql('SELECT webos_files.open_home()').fetchone()==('pending',):
                    sql("SELECT webos_files.finish_tree_home(ARRAY['Documents'])")
                yield
                sql('RESET ROLE')

        def ref(row):
            return f'{row[0]}.{row[1]}'

        def schema(path):
            if catalog and path.endswith('.expensebook'):
                return 'webos_expense'
            if ledger_catalog and path.endswith('.accountingbook'):
                return 'webos_accounting'
            return None

        def catalog_info(row):
            item,_,token,digest,size=row[:5]
            return item,int(token.rsplit('.',1)[1]),digest,size,True

        def save(path,document,prior=None):
            body=json.dumps(document,ensure_ascii=False).encode()
            if owner_schema:=schema(path):
                return catalog_info(sql(f'SELECT * FROM {owner_schema}.save_project(%s,%s,%s,%s)',
                    (prior[0] if prior else uuid4(),path,ref(prior) if prior else None,body)).fetchone())
            return sql('SELECT * FROM webos_files.accept_transfer(%s,%s,%s,%s,%s)',
                       ([path],prior[2] if prior else None,body,sha256(body).hexdigest(),ref(prior) if prior else None)).fetchone()

        def opened(path,row):
            if owner_schema:=schema(path):
                binary,=sql(f'SELECT body FROM {owner_schema}.open_project(%s,%s)',(row[0],ref(row))).fetchone()
            else:
                binary,=sql('SELECT webos_files.open_generated(%s,%s,%s)',([path],row[0],row[1])).fetchone()
            assert row[2]==sha256(binary).hexdigest() and row[3]==len(binary)
            return json.loads(binary)

        def reject(label,code,operation):
            try:
                with db.transaction():
                    operation()
            except psycopg.Error as error:
                assert error.sqlstate==code,(label,error.sqlstate,str(error))
            else:
                raise AssertionError(label)
            checks.append(label)

        owner=account('expenses','accounting')
        worker=account('expenses')
        outsider=account()
        team=uuid4()
        path='Route supply costs.expensebook'
        ledger_path='Fictional route ledger.accountingbook'
        accounts=deepcopy(accounting)
        accounts['projectId']=str(uuid4())
        accounts['backup']['collections']['txns']=[]
        accounts['backup']['settings']['closeDate']='2027-01-31'
        ledger_book=(accounts.get('location') or {}).get('id','@primary')
        mapped={key:next(row['id'] for row in accounts['backup']['collections']['accounts'] if row['name']==name)
            for key,name in [('expense','Office Supplies and Software'),('payable','Accounts Payable'),('bank','Checking')]}

        def connect(source,target,name=path,currency='USD'):
            if catalog or ledger_catalog:
                return sql('SELECT webos_expense.route_catalog_ledger(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)',
                    (team,None if catalog else [name],source[0] if catalog else None,ref(source),
                     None if ledger_catalog else [ledger_path],target[0] if ledger_catalog else None,
                     ref(target),ledger_book,currency,json.dumps(mapped))).fetchone()[0]
            return sql('SELECT webos_expense.route_ledger(%s,%s,%s,%s,%s,%s,%s,%s)',
                       (team,[name],ref(source),[ledger_path],ref(target),ledger_book,currency,json.dumps(mapped))).fetchone()[0]

        def journals():
            if catalog:
                return sql('SELECT webos_expense.catalog_ledger_status(%s,%s)',(team,start[0])).fetchone()[0][0]['receipts']
            return sql('SELECT webos_expense.ledger_status(%s,%s)',(team,[path])).fetchone()[0][0]['receipts']

        def ledger_head():
            if ledger_catalog:
                return catalog_info(sql('SELECT * FROM webos_accounting.open_project(%s,NULL)',(closed[0],)).fetchone())
            return sql('SELECT * FROM webos_files.file_info(%s)',([ledger_path],)).fetchone()

        def advance():
            return sql('SELECT webos_accounting.advance()').fetchone()[0]

        report=final['backup']['reports'][0]
        history=report['revisions'][0]
        original=history['expenses'][0]
        current=report['settlement']['expenses'][0]
        old_attachment=original['receiptPath']
        new_attachment=current['receiptPath']

        draft=deepcopy(starter)
        draft['backup']['expenses']={'2027-01':[deepcopy(original)],'2027-02':[]}
        draft['backup']['reports']=[dict(report,status='draft',revision=1,revisions=[],settlement=None,
                                      submittedAt=None,approvedAt=None,reimbursedAt=None)]
        for key in ('files','receiptSizes'):
            draft[key]={old_attachment:final[key][old_attachment]}
        submitted=deepcopy(draft)
        submitted['backup']['reports'][0].update(status='submitted',submittedAt=history['reimbursedAt'])
        approved=deepcopy(submitted)
        approved['backup']['reports'][0].update(status='approved',approvedAt=history['reimbursedAt'])
        reimbursed=deepcopy(approved)
        reimbursed['backup']['reports'][0].update(status='reimbursed',reimbursedAt=history['reimbursedAt'],
                                               settlement={k:v for k,v in history.items() if k not in ('reason','correctedAt')})
        corrected=deepcopy(final)
        corrected['backup']['reports'][0].update(status='draft',submittedAt=None,approvedAt=None,reimbursedAt=None,settlement=None)
        corrected['backup']['statements']=[dict(id='st-corrected',batchId='bank-batch',source='Fictional bank',
            date=current['date'],description='Corrected supplies',amount=70,currency='USD',matchedExpenseId=current['id'])]
        corrected['backup']['expenses']['2027-01'][0].update(statementLineId='st-corrected',reconciled=True)
        corrected_final=deepcopy(corrected)
        corrected_final['backup']['reports'][0]=deepcopy(report)

        with session(owner):
            sql('SELECT webos_teams.create_business(%s,%s)',(team,'Route financing rehearsal'))
            sql('SELECT webos_teams.set_worker(%s,%s,true)',(team,worker[0]))
            start=save(path,starter)
            check('The starter ZIP becomes a generated signed edition',start[4] and opened(path,start)==starter)
            if catalog:
                check('The catalog lists the exact saved revision',
                    (start[0],path,ref(start),start[2]) in [row[:4] for row in sql('SELECT * FROM webos_expense.list_projects(NULL)')])
            closed=save(ledger_path,accounts)
            reject('Currency mismatch cannot attach a different Accounting book','22023',lambda:connect(start,closed,currency='GBP'))
            route=connect(start,closed)
            check('Connecting the draft starts no journal and returns the same route on retry',connect(start,closed)==route and not journals())
            first=save(path,draft,start)
            check('Draft rows and original receipt match their archive',opened(path,first)==draft)
            s=save(path,submitted,first)
            bad=deepcopy(submitted)
            bad['backup']['expenses']['2027-01'][0]['amount']=101
            reject('A submitted report locks its monetary and receipt facts','WF409',lambda:save(path,bad,s))
            a=save(path,approved,s)
            check('Approval creates a payable event before any reimbursement',
                  [event['kind'] for event in journals()]==['expense-approval'])
            isolated='Unconnected approved report.expensebook'
            accepted_approval=save(isolated,approved)
            reject('An unconnected approved book cannot return to draft','WF409',lambda:save(isolated,draft,accepted_approval))
            changed_approval=deepcopy(approved)
            changed_approval['backup']['reports'][0]['approvedAt']+=1
            reject('An unconnected accepted approval preserves its decision stamp','WF409',
                   lambda:save(isolated,changed_approval,accepted_approval))
            r=save(path,reimbursed,a)
            check('Initial USD 100 reimbursement regenerates',opened(path,r)==reimbursed)
            prior=save(path,corrected,r)
            done=save(path,corrected_final,prior)
            outcome=opened(path,done)
            check('Initial USD 100 and corrected USD 70 coexist with both original files',outcome==corrected_final
                and [outcome['files'][p] for p in (old_attachment,new_attachment)]==[final['files'][p] for p in (old_attachment,new_attachment)])
            reject('A stale draft cannot replace the accepted correction','WF409',lambda:save(path,corrected,prior))
            bad=deepcopy(corrected_final)
            bad['backup']['reports'][0]['revisions'][0]['reason']='Rewritten history'
            reject('The settled archive cannot be rewritten','WF409',lambda:save(path,bad,done))
            bad=deepcopy(corrected_final)
            altered=base64.b64encode(b'different bytes at the original path').decode()
            bad['files'][old_attachment]=altered
            bad['receiptSizes'][old_attachment]=len(base64.b64decode(altered))
            reject('Original receipt identity survives a byte replacement attempt','WF409',lambda:save(path,bad,done))
            bad=deepcopy(corrected_final)
            bad['backup']['statements'][0]['matchedExpenseId']='outside-record'
            reject('An inconsistent statement match is refused','22023',lambda:save(path,bad,done))
            bad=deepcopy(draft)
            bad['backup']['expenses']['2027-01'][0]['amount']=99.001
            reject('A fractional cent cannot enter the expense book','22023',lambda:save('Invalid cents.expensebook',bad))
            for code,site,zone,amount in [('GBP','London','Europe/London',79.95),('JPY','Tokyo','Asia/Tokyo',8000)]:
                other=deepcopy(draft)
                other['backup']['reports'][0].update(location=site,timeZone=zone)
                other['backup']['expenses']['2027-01'][0].update(amount=amount,currency=code)
                name=site+'.expensebook'
                check(code+' with its own accepted date and reporting zone',opened(name,save(name,other))==other)
            region=deepcopy(draft)
            region['backup']['expenses']['2027-01'][0].update(amount=8000.01,currency='JPY')
            reject('A fractional yen is refused','22023',lambda:save('Invalid yen.expensebook',region))
            imported=save('Portable project.expensebook',final)
            check('The closing ZIP can be imported independently without losing history',opened('Portable project.expensebook',imported)==final)
            reject('A portable copy cannot post again in the same business','WF409',lambda:connect(imported,closed,'Portable project.expensebook'))
            check('The closed Accounting month holds all four entries at their accepted source revisions',
                  advance()==0 and ref(ledger_head())==ref(closed) and len(journals())==4
                  and journals()[0]['issue']=='Destination period is closed')
            accounts['backup']['settings'].pop('closeDate')
            opened_ledger=save(ledger_path,accounts,closed)
            reject('Files cannot read raw expense facts','42501',lambda:sql('SELECT * FROM webos_expense.field_fact'))

        with session(worker):
            reject('Another account cannot open the owner’s edition','WF404' if catalog else 'WF409',lambda:opened(path,done))
            reject('Worker cannot inspect the manager’s Accounting receipts','42501',journals)
        if not retirement:
            with session(outsider):
                reject('An ordinary account cannot write the protected project type','42501',lambda:save('Unenrolled.expensebook',starter))
        else:
            def renewal(query,*args):
                with db.transaction():
                    sql('SET LOCAL ROLE webos_live_renewal')
                    assert sql('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user').fetchone()==(False,False)
                    result=one(query,*args)
                    sql('RESET ROLE')
                    return result

            def expire():
                return renewal('SELECT webos_credit.process_due(%s,%s)',owner[0],deadline)

            def sweep():
                return renewal('SELECT webos_credit.purge_retired_files(%s)',owner[0])

            with session(owner):
                if catalog:
                    shared=one("SELECT webos_teams.share_app_document('expenses',%s,%s,%s,%s,'edit')",
                               team,accepted_approval[0],ref(accepted_approval),worker[0])
                else:
                    shared=one("SELECT webos_teams.share_document('expenses',%s,%s,%s,%s,'edit')",
                               team,[isolated],ref(accepted_approval),worker[0])
                dangling_name='Unused route.expensebook'
                unused_body=deepcopy(draft)
                unused_body['projectId']=str(uuid4())
                unused=save(dangling_name,unused_body)
                unused_route=connect(unused,opened_ledger,dangling_name)
                private=deepcopy(corrected_final)
                receipt_id='private'+uuid4().hex
                private_receipt=f'expenses-data/receipts/{receipt_id}.pdf'
                private_bytes=('Synthetic unissued receipt '+receipt_id).encode()
                private['backup']['expenses']['2027-01'].append(dict(
                    original,id=receipt_id,reportId=None,statementLineId=None,reconciled=False,
                    receiptPath=private_receipt,receiptMime='application/pdf'))
                private['files'][private_receipt]=base64.b64encode(private_bytes).decode()
                private['receiptSizes'][private_receipt]=len(private_bytes)
                unissued=save(path,private,done)
                check('Unissued attached expense saves without another posting',
                      opened(path,unissued)==private and len(journals())==4)
                reject('Files runtime cannot call Expense cleanup','42501',lambda:one(
                    'SELECT webos_expense.purge_private_project(%s,%s)',owner[0],unused[0]))
            reject('Renewal cannot clean an active owner','42501',sweep)
            one('SELECT webos_credit.finish_signup(%s)',owner[0])
            charge=str(uuid4())
            one("SELECT webos_ledger.reserve_charge(%s,%s,9801,'Synthetic prior charge')",charge,owner[0])
            one("SELECT webos_ledger.finish_charge(%s,%s,'posted')",charge,owner[0])
            deadline=one('UPDATE webos_credit.account_lifetime SET paid_through='
                         'floor(extract(epoch FROM clock_timestamp()))-60 WHERE subject=%s RETURNING paid_through',owner[0])
            check('The four undelivered Expense postings defer retirement of the Accounting owner',
                  expire()=='deferred' and not one('SELECT disabled FROM webos_identity.account WHERE subject=%s',owner[0]))
        sql("UPDATE webos_accounting.retry SET retry_after=clock_timestamp()-interval '1 second' "
            "WHERE event IN (SELECT event FROM webos_accounting.event WHERE route=%s)",(route,))
        with session(owner):
            class Interrupted(Exception):
                pass

            try:
                with db.transaction():
                    assert advance()==0
                    raise Interrupted
            except Interrupted:
                pass
            check('An interrupted Accounting transaction leaves the four entries pending',
                  ref(ledger_head())==ref(opened_ledger) and all(row['revision'] is None for row in journals()))
            accepted=[]
            for _ in range(4):
                assert advance()==0
                accepted.append(ref(ledger_head()))
            events=journals()
            check('Approval, reimbursement and both corrections post once to four Accounting revisions',
                  sorted(row['revision'] for row in events)==sorted(accepted) and len(set(accepted))==4 and advance() is None)
            check('A delivery retry returns its existing accepted revision',sql('SELECT webos_accounting.deliver(%s,%s)',
                  (team,events[0]['event'])).fetchone()[0]==events[0]['revision'] and ref(ledger_head())==accepted[-1])
        check('All four postings balance, payable clears and the final cash and expense are USD 70',dict(sql(
            'SELECT line.account,sum(line.amount) FROM webos_accounting.event_line line JOIN webos_accounting.event e USING(event) '
            'WHERE e.route=%s GROUP BY line.account',(route,)).fetchall())==
            {mapped['expense']:7000,mapped['payable']:0,mapped['bank']:-7000})
        check('The two wire match fields have one stored relational fact',sql(
            'SELECT statement_id,expense_id FROM webos_expense.statement_match WHERE (subject,item)=(%s,%s) AND until IS NULL',
            (owner[0],done[0])).fetchall()==[('st-corrected',current['id'])])
        check('Files generates all accepted project bodies without archiving copies',sql(
            "SELECT count(*) FROM webos_files.revision r JOIN webos_files.content c USING(digest) WHERE r.subject=%s AND r.codec='expenses/1-json-1'",
            (owner[0],)).fetchone()==(0,))
        for key in (old_attachment,new_attachment):
            original_bytes=base64.b64decode(final['files'][key])
            check('Exact archival receipt checksum for '+key.rsplit('/',1)[1],sql(
                'SELECT c.bytes FROM webos_expense.receipt r JOIN webos_files.content c USING(digest) WHERE (r.subject,r.item,r.path)=(%s,%s,%s)',
                (owner[0],done[0],key)).fetchone()==(original_bytes,))
        if retirement:
            check('Retirement succeeds after all four posts and skips on retry',expire()=='retiring' and expire()=='skipped')
            check('Only an explicitly shared expense book is archived for the worker',sql(
                "SELECT project,ordinal,digest FROM webos_teams.retired_project_entry WHERE subject=%s AND kind='expenses'",(owner[0],)
            ).fetchall()==[(shared,accepted_approval[1],accepted_approval[2])])
            swept=sweep()
            assert swept['deferred']==0 and swept['removed']>=2,swept
            checks.append('Cleanup has no unresolved project references')
            kept=(a,r,prior,done)
            check('Only approval, reimbursement and correction revisions survive in the private routed book',sql(
                'SELECT ordinal FROM webos_files.revision WHERE (subject,id)=(%s,%s) ORDER BY ordinal',(owner[0],done[0])
            ).fetchall()==[(row[1],) for row in kept])
            for row in (*kept,accepted_approval,imported):
                body=one('SELECT webos_files.revision_bytes(%s,%s,%s)',owner[0],*row[:2])
                assert (sha256(body).hexdigest(),len(body))==row[2:4],row
            checks.append('Every accepted Expense edition regenerates at its exact pre-retirement checksum')
            check('The original USD 100 and corrected USD 70 still carry both exact receipt files',
                  json.loads(one('SELECT webos_files.revision_bytes(%s,%s,%s)',owner[0],*done[:2]))['files']==final['files'])
            check('The unissued receipt bytes and never-used accounting route and origin are removed',
                  not one('SELECT EXISTS(SELECT FROM webos_files.content WHERE digest=%s)',sha256(private_bytes).hexdigest())
                  and not one('SELECT EXISTS(SELECT FROM webos_accounting.route WHERE route=%s)',unused_route)
                  and not one('SELECT EXISTS(SELECT FROM webos_expense.accounting_origin WHERE (owner_subject,item)=(%s,%s))',
                              owner[0],unused[0]))
            surviving=sql("""SELECT e.ordinal,d.item::text||'.'||d.ordinal FROM webos_accounting.event e
                             JOIN webos_accounting.delivery d USING(event) WHERE e.route=%s ORDER BY e.ordinal,e.kind""",
                          (route,)).fetchall()
            check('All four posting receipts still resolve to their source and destination editions',
                  [ordinal for ordinal,_ in surviving]==[a[1],r[1],done[1],done[1]]
                  and {revision for _,revision in surviving}==set(accepted)
                  and one('SELECT count(*) FROM webos_expense.correction c JOIN webos_accounting.event e USING(event) WHERE e.route=%s',route)==2)
            with session(owner, ready=False):
                reject('The retired owner cannot reopen the private Expense book','42501',lambda:opened(path,done))
            with session(outsider):
                check('An ordinary outsider sees no Expense archive',one(
                    "SELECT count(*) FROM webos_teams.document_sources('expenses')")==0)
                reject('An ordinary outsider cannot copy the shared archive','42501',lambda:one(
                    "SELECT webos_teams.take_app_document('expenses',%s,%s,'Outside copy',%s)",team,shared,uuid4()))
            with session(worker):
                check('The worker’s prior edit grant now lists a read-only archived approval',sql(
                    "SELECT project,permission,catalog FROM webos_teams.document_sources('expenses')"
                ).fetchall()==[(shared,'read',catalog)])
                copy_name='Shared approved expenses.expensebook'
                if catalog:
                    copied=one("SELECT webos_teams.take_app_document('expenses',%s,%s,%s,%s)",team,shared,copy_name,uuid4())
                    shared_bytes=one('SELECT body FROM webos_expense.open_project(%s,NULL)',copied)
                    write=lambda:one("SELECT webos_teams.submit_app_document('expenses',%s,%s,%s,%s,%s)",
                                     team,shared,copied,f'{copied}.1',ref(accepted_approval))
                else:
                    copied=one("SELECT webos_teams.take_document('expenses',%s,%s,%s,%s)",team,shared,copy_name,uuid4())
                    shared_bytes=one('SELECT webos_files.open_generated(%s,%s,1)',[copy_name],copied)
                    write=lambda:one("SELECT webos_teams.submit_document('expenses',%s,%s,%s,%s,%s)",
                                     team,shared,[copy_name],f'{copied}.1',ref(accepted_approval))
                check('The worker can reopen the exact approved edition and receipt',
                      sha256(shared_bytes).hexdigest()==accepted_approval[2] and json.loads(shared_bytes)==approved)
                reject('The worker cannot submit to the archived Expense book','42501',write)
            check('Repeated cleanup leaves all retained evidence intact',sweep()==dict(
                removed=0,directories=0,content=0,preserved=swept['preserved'],deferred=0))
            sql('SET CONSTRAINTS ALL IMMEDIATE')
        db.rollback()
    return {'count':len(checks),'checks':checks}
