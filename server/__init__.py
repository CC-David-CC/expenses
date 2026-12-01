"""Expenses commands use the signed-in WebOS Files authority."""
import json
from uuid import UUID

from webos_storage.policy import Denied, exact, parts
from webos_storage.team_projects import TEAM_FIELDS, dispatch_project


def dispatch(store, principal, request):
    operation = request.get('operation')
    if not isinstance(operation, str):
        raise Denied('Expected an Expenses command')
    if operation in TEAM_FIELDS:
        return dispatch_project(store, principal, request, app='expenses')
    fields = ('resource', 'operation', 'business', 'path')
    if operation == 'ledger-route':
        fields += ('revision', 'destination', 'destinationRevision', 'destinationBook', 'currency', 'accounts')
    elif operation != 'ledger-status':
        raise Denied('Unknown Expenses command')
    exact(request, fields)
    business = request['business']
    try:
        if not isinstance(business, str) or str(UUID(business)) != business:
            raise ValueError
    except ValueError as error:
        raise Denied('Expected a business ID') from error
    source = list(parts(request['path']))
    if operation == 'ledger-status':
        with store.tree(principal) as db:
            routes, = db.execute('SELECT webos_expense.ledger_status(%s,%s)', (business, source)).fetchone()
        return {'routes': routes}
    keys = ('revision', 'destinationRevision', 'destinationBook', 'currency')
    if any(not isinstance(request[key], str) or not 1 <= len(request[key]) <= 128 for key in keys):
        raise Denied('Expected both accepted revisions and an Accounting book')
    accounts = request['accounts']
    if not isinstance(accounts, dict) or set(accounts) != {'expense', 'payable', 'bank'} or any(
        not isinstance(value, str) or not 1 <= len(value) <= 128 for value in accounts.values()
    ):
        raise Denied('Expected expense, payable and settlement accounts')
    destination = list(parts(request['destination']))
    with store.tree(principal) as db:
        route, = db.execute('SELECT webos_expense.route_ledger(%s,%s,%s,%s,%s,%s,%s,%s)', (
            business, source, request['revision'], destination, request['destinationRevision'],
            request['destinationBook'], request['currency'], json.dumps(accounts),
        )).fetchone()
    return {'route': str(route)}
