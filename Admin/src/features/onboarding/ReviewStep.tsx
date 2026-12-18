import { Link } from 'react-router';
import { Button } from '../../components/ui/Button';
import type { Form, Review, Result } from './model';

const captions = {
  add: 'Add now',
  invite: 'Send invitations',
  resend: 'Replace invitations',
  skip: 'No change',
  blocked: 'Needs attention',
};
export function adminCount(plan: Review) {
  return plan.rows.filter(
    (row) => (row.role === 'admin' || row.orgRole === 'admin') && row.action !== 'skip',
  ).length;
}
export function actionLabel(f: Form, plan: Review) {
  const adds = plan.rows.filter((r) => r.action === 'add').length;
  const invites = plan.rows.filter((r) => r.action === 'invite' || r.action === 'resend').length;
  const parts = [
    f.newOrg ? 'Create organisation' : '',
    f.newTeam ? 'Create team' : '',
    adds ? 'Add ' + adds + (adds === 1 ? ' person' : ' people') : '',
    invites ? 'Send ' + invites + (invites === 1 ? ' invitation' : ' invitations') : '',
  ].filter(Boolean);
  return parts.map((p, i) => (i ? p.toLowerCase() : p)).join(', ') || 'Finish';
}
export function ReviewStep({
  form: f,
  plan,
  go,
  checked,
  confirm,
}: {
  form: Form;
  plan: Review;
  go: (step: number) => void;
  checked: boolean;
  confirm: (checked: boolean) => void;
}) {
  const admins = adminCount(plan);
  return (
    <div className="space-y-5">
      <div className="rounded-lg border border-gray-200 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-semibold">Organisation and team</h3>
          <Button variant="ghost" onClick={() => go(2)}>
            Edit destination
          </Button>
        </div>
        <p className="break-words font-medium">
          {f.newOrg ? f.orgName + ' (new)' : f.org?.name} · {plan.domain}
        </p>
        <p className="break-words text-gray-600">
          {f.newOrg ? 'Owner ' + plan.ownerEmail : f.org?.detail}
        </p>
        <p className="mt-2 break-words">
          Team ·{' '}
          {f.newTeam
            ? f.teamName + ' (new)'
            : f.newOrg
              ? f.orgName + ' (default)'
              : f.team?.name + ' · ' + f.team?.detail}
        </p>
        {f.newTeam && f.description && <p className="break-words text-gray-600">{f.description}</p>}
      </div>
      {plan.rows.length > 0 && (
        <div className="flex justify-end">
          <Button variant="ghost" onClick={() => go(3)}>
            Edit people and roles
          </Button>
        </div>
      )}
      {Object.entries(captions).map(([action, caption]) => {
        const rows = plan.rows.filter((r) => r.action === action);
        return rows.length ? (
          <section key={action}>
            <h3 className="font-semibold">
              {caption} ({rows.length})
            </h3>
            <ul className="divide-y divide-gray-100">
              {rows.map((row) => (
                <li className="py-2" key={row.email}>
                  <div className="flex flex-wrap justify-between gap-2">
                    <strong className="break-all font-medium">{row.email}</strong>
                    <span
                      className={
                        row.role === 'admin' ||
                        row.orgRole === 'admin' ||
                        row.existingOrgRole === 'admin' ||
                        row.existingOrgRole === 'owner'
                          ? 'font-medium text-amber-800'
                          : 'text-gray-600'
                      }
                    >
                      {row.existingOrgRole
                        ? `${row.existingOrgRole === 'admin' ? 'Organisation admin' : row.existingOrgRole === 'owner' ? 'Organisation owner' : row.existingOrgRole === 'member' ? 'Org member' : row.existingOrgRole} (unchanged)`
                        : row.orgRole === 'admin'
                          ? 'Organisation admin'
                          : 'Org member'}{' '}
                      · {row.role === 'admin' ? 'Team admin' : 'Team member'}
                    </span>
                  </div>
                  <p className="text-xs text-gray-600">
                    {row.name && row.name + ' · '}
                    {row.reason}
                  </p>
                  {row.warning && <p className="text-xs text-amber-800">{row.warning}</p>}
                </li>
              ))}
            </ul>
          </section>
        ) : null;
      })}
      {admins > 0 && (
        <label className="flex items-center gap-2 rounded-lg bg-amber-50 p-3">
          <input type="checkbox" checked={checked} onChange={(e) => confirm(e.target.checked)} />I
          checked who will receive organisation or team administrator access ({admins}).
        </label>
      )}
    </div>
  );
}
export function Results({
  result,
  reset,
  retry,
}: {
  result: Result;
  reset: () => void;
  retry: () => void;
}) {
  const { target: t, failed, unconfirmed } = result;
  return (
    <div className="space-y-4">
      <h2 tabIndex={-1} className="text-base font-semibold">
        {unconfirmed
          ? 'Changes saved'
          : failed.length
            ? 'Some invitations need attention'
            : 'Onboarding complete'}
      </h2>
      <p>
        {t.added} added to the team · {t.invitations}{' '}
        {t.invitations === 1 ? 'invitation' : 'invitations'} created
      </p>
      {unconfirmed && (
        <p>The first response was lost. Check the invitations before sending more.</p>
      )}
      {failed.length > 0 && (
        <>
          <p>
            We could not confirm these emails were sent. Review only these addresses before
            replacing their invitation links.
          </p>
          <ul>
            {failed.map((email) => (
              <li key={email} className="break-all">
                {email}
              </li>
            ))}
          </ul>
          <Button onClick={retry}>Review failed invitations ({failed.length})</Button>
        </>
      )}
      <div className="flex flex-wrap items-center gap-4">
        <Link
          className="rounded-lg bg-indigo-600 px-4 py-3 font-medium text-white"
          to={'/organisations/' + t.orgId + '/teams/' + t.teamId}
        >
          Open team
        </Link>
        <Link className="text-indigo-700" to={'/organisations/' + t.orgId + '?tab=invitations'}>
          View invitations
        </Link>
        <Button onClick={reset}>Start another</Button>
      </div>
    </div>
  );
}
