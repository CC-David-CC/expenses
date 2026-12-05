"""Expenses commands use the signed-in WebOS Files authority."""
import base64
import json
import re
from uuid import UUID

from webos_storage.policy import Denied, exact, parts
from webos_storage.team_projects import TEAM_CATALOG_FIELDS, TEAM_FIELDS, dispatch_project
from webos_storage.user_store import Conflict


MAX_PROJECT_BYTES = 128 * 1024 * 1024
PROJECT_FIELDS = {
    'project-list': ('after',),
    'project-open': ('project', 'expectedRevision'),
    'project-save': ('project', 'title', 'expectedRevision', 'data'),
}
REIMBURSEMENT_FIELDS = {
    'reimbursement-options': (),
    'reimbursement-details': ('report',),
    'reimbursement-quote': ('report', 'account', 'amount', 'terms'),
    'reimbursement-pay': ('report', 'account', 'amount', 'terms', 'reference', 'fee', 'mandate'),
}


def identifier(value):
    try:
        if isinstance(value, str) and str(UUID(value)) == value:
            return value
    except ValueError:
        pass
    raise Denied('Expected an immutable project or business ID')


def project_revision(project, value):
    if not isinstance(value, str) or not re.fullmatch(re.escape(project) + r'\.[1-9][0-9]{0,18}', value):
        raise Denied('Expected the accepted project revision')


def receipt(row):
    item, title, revision, digest, size = row[:5]
    return {'id':str(item), 'title':title, 'acceptedRevision':revision, 'sha256':digest, 'bytes':size}


def project_request(store, principal, request):
    operation = request['operation']
    exact(request, ('resource', 'operation', *PROJECT_FIELDS[operation]))
    if operation == 'project-list':
        after = request['after']
        with store.tree(principal) as db:
            rows = db.execute('SELECT * FROM webos_expense.list_projects(%s)',
                              (None if after is None else identifier(after),)).fetchall()
        return {'projects':[receipt(row) for row in rows[:64]], 'next':str(rows[63][0]) if len(rows)>64 else None}
    project = identifier(request['project'])
    expected = request['expectedRevision']
    if expected is not None:
        project_revision(project, expected)
    if operation == 'project-open':
        with store.tree(principal) as db:
            row = db.execute('SELECT * FROM webos_expense.open_project(%s,%s)', (project,expected)).fetchone()
        return {**receipt(row), 'data':base64.b64encode(row[5]).decode('ascii')}

    title, encoded = request['title'], request['data']
    if not isinstance(title,str) or title != title.strip() or not 1 <= len(title) <= 120:
        raise Denied('Expected a expense book name')
    if not isinstance(encoded,str) or not 0 < len(encoded) <= 4*((MAX_PROJECT_BYTES+2)//3):
        raise Denied('Expected a bounded expense book')
    try:
        data = base64.b64decode(encoded, validate=True)
    except ValueError:
        raise Denied('Invalid expense book encoding') from None
    with store.mutation(principal) as db:
        row = db.execute('SELECT * FROM webos_expense.save_project(%s,%s,%s,%s)',(project,title,expected,data)).fetchone()
    if store.on_project_activity:
        store.on_project_activity(principal)
    return receipt(row)


def reimbursement_request(store, principal, request, transfers):
    op = request['operation']
    source = 'project' if 'project' in request else 'path'
    fields = REIMBURSEMENT_FIELDS[op]
    exact(request, ('resource', 'operation', 'business', source, 'revision', *fields))
    if not transfers:
        raise Denied('Organization wallet transfers are unavailable')
    business = identifier(request['business'])
    item = identifier(request['project']) if source == 'project' else None
    path = None if item else list(parts(request['path']))
    revision = request['revision']
    if not isinstance(revision, str) or not re.fullmatch(r'[a-f0-9-]{36}\.[1-9][0-9]{0,18}', revision):
        raise Denied('Expected the approved expense book revision')
    if item:
        project_revision(item, revision)
    command = {key: request[key] for key in ('operation', *fields)}
    for key in ('report', 'account'):
        if key in command and (not isinstance(command[key], str) or not re.fullmatch(r'[A-Za-z0-9_-]{1,128}', command[key])):
            raise Denied('Choose a report and an account from the saved book')
    if 'amount' in command:
        amount, terms = command['amount'], command['terms']
        if (not isinstance(amount, str) or not re.fullmatch(r'[1-9][0-9]{0,18}', amount)
                or int(amount) > 9*10**18 or not isinstance(terms, str) or not 1 <= len(terms) <= 400 or terms != terms.strip()):
            raise Denied('Enter the agreed whole CC principal and the settlement terms')
    if op == 'reimbursement-pay':
        identifier(command['reference'])
        if command['mandate'] is not None:
            identifier(command['mandate'])
        fee = command['fee']
        if not isinstance(fee, str) or not re.fullmatch(r'0|[1-9][0-9]{0,18}', fee) or int(fee) > 9*10**18:
            raise Denied('Review the current Treasury fee')
    try:
        transaction = store.mutation if op == 'reimbursement-pay' else store.tree
        with transaction(principal) as db:
            return db.execute('SELECT webos_expense.cc_reimbursement_command(%s,%s,%s,%s,%s,%s)',
                              (business, path, item, revision, json.dumps(command), transfers)).fetchone()[0]
    except Exception as error:
        if getattr(error, 'sqlstate', None) == 'WB409':
            raise Conflict(error.diag.message_primary) from None
        if getattr(error, 'sqlstate', None) == 'WB422':
            raise Denied(error.diag.message_primary) from None
        raise


def dispatch(store, principal, request, *, transfers=False):
    app = 'expenses'
    operation = request.get('operation')
    if request.get('resource') != app or not isinstance(operation, str):
        raise Denied('Expected an Expenses command')
    if operation in PROJECT_FIELDS:
        return project_request(store, principal, request)
    if operation in TEAM_FIELDS or operation in TEAM_CATALOG_FIELDS:
        return dispatch_project(store, principal, request, app=app, catalog_projects=True)
    if operation in REIMBURSEMENT_FIELDS:
        return reimbursement_request(store, principal, request, transfers)
    catalog = 'project' in request
    catalog_destination = 'destinationProject' in request
    source_key = 'project' if catalog else 'path'
    destination_key = 'destinationProject' if catalog_destination else 'destination'
    fields = ('resource', 'operation', 'business', source_key)
    if operation == 'ledger-route':
        fields += ('revision', destination_key, 'destinationRevision', 'destinationBook', 'currency', 'accounts')
    elif operation != 'ledger-status':
        raise Denied('Unknown Expenses command')
    exact(request, fields)
    business = identifier(request['business'])
    source = identifier(request[source_key]) if catalog else list(parts(request[source_key]))
    if operation == 'ledger-status':
        query = ('SELECT webos_expense.catalog_ledger_status(%s,%s)' if catalog else
                 'SELECT webos_expense.ledger_status(%s,%s)')
        with store.tree(principal) as db:
            routes, = db.execute(query, (business, source)).fetchone()
        return {'routes': routes}
    keys = ('revision', 'destinationRevision', 'destinationBook', 'currency')
    if any(not isinstance(request[key], str) or not 1 <= len(request[key]) <= 128 for key in keys):
        raise Denied('Expected both accepted revisions and an Accounting book')
    accounts = request['accounts']
    if not isinstance(accounts, dict) or set(accounts) != {'expense', 'payable', 'bank'} or any(
        not isinstance(value, str) or not 1 <= len(value) <= 128 for value in accounts.values()
    ):
        raise Denied('Expected expense, payable and settlement accounts')
    destination = identifier(request[destination_key]) if catalog_destination else list(parts(request[destination_key]))
    if catalog:
        project_revision(source, request['revision'])
    if catalog_destination:
        project_revision(destination, request['destinationRevision'])
    args = (request['destinationRevision'], request['destinationBook'], request['currency'], json.dumps(accounts))
    with store.tree(principal) as db:
        if catalog or catalog_destination:
            route, = db.execute('SELECT webos_expense.route_catalog_ledger(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)', (
                business, None if catalog else source, source if catalog else None, request['revision'],
                None if catalog_destination else destination, destination if catalog_destination else None, *args,
            )).fetchone()
        else:
            route, = db.execute('SELECT webos_expense.route_ledger(%s,%s,%s,%s,%s,%s,%s,%s)',
                                (business, source, request['revision'], destination, *args)).fetchone()
    return {'route': str(route)}
