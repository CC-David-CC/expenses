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


def replay(database, starter, final, accounting=None, *, catalog=False, ledger_catalog=False):
    if not database.startswith('webos_qa_expenses'):
        raise ValueError('Use an isolated Expenses database')
    checks=[]
    with psycopg.connect(dbname=database) as db:
        sql=db.execute
        sql("SET LOCAL statement_timeout='65s'")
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
            sql('INSERT INTO webos_teams.enrolled VALUES(%s)',(subject,))
            for app in previews:
                sql('INSERT INTO webos_files.app_preview VALUES(%s,%s)',(app,subject))
            return subject,sid,x,y,*epochs

        @contextmanager
        def session(identity):
            with db.transaction():
                sql('SET LOCAL ROLE webos_live_files')
                assert sql('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user').fetchone()==(False,False)
                for key,value in zip(('subject','session','key_x','key_y','tree_epoch','admission_epoch'),identity,strict=True):
                    sql('SELECT set_config(%s,%s,true)',('webos_files.'+key,value))
                if sql('SELECT webos_files.open_home()').fetchone()==('pending',):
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
            reject('Another preview account cannot open the owner’s edition','WF404' if catalog else 'WF409',lambda:opened(path,done))
            reject('Worker cannot inspect the manager’s Accounting receipts','42501',journals)
        with session(outsider):
            reject('An ordinary account cannot write the protected project type','42501',lambda:save('Unenrolled.expensebook',starter))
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
        db.rollback()
    return {'count':len(checks),'checks':checks}
