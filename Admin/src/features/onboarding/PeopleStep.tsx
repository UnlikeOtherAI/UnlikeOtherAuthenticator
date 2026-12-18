import { Button } from '../../components/ui/Button';
import { TextAreaField, SelectField } from '../../components/ui/FormFields';
import { targetLabel, type Edit, type Form, type Person, type Review } from './model';

export function PeopleStep({
  form: f,
  edit,
  add,
  review,
  back,
}: {
  form: Form;
  edit: Edit;
  add: () => void;
  review?: Review;
  back: () => void;
}) {
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-gray-50 p-3">
        <strong className="min-w-0 break-words font-medium text-gray-900">{targetLabel(f)}</strong>
        <Button variant="ghost" onClick={back}>
          Change
        </Button>
      </div>
      <div>
        <label htmlFor="emails" className="font-medium">
          Email addresses
        </label>
        <TextAreaField
          className="mt-2"
          id="emails"
          rows={3}
          placeholder="ana@example.com, ben@example.com"
          value={f.addresses}
          onChange={(e) => edit({ addresses: e.target.value })}
        />
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2">
          <p className="text-xs text-gray-600">
            Paste up to 200 addresses. Separate them with commas, spaces or new lines.
          </p>
          <Button onClick={add}>Add to list</Button>
        </div>
      </div>
      {f.people.length > 0 && (
        <div>
          <h3 className="mb-2 font-semibold">
            {f.people.length} {f.people.length === 1 ? 'person' : 'people'}
          </h3>
          <ul className="divide-y divide-gray-100 border-y border-gray-200">
            {f.people.map((person, i) => {
              const row = review?.rows.find(
                (r) =>
                  r.email === person.email &&
                  r.role === person.role &&
                  (r.orgRole ?? 'member') === (person.orgRole ?? 'member'),
              );
              return (
                <li key={person.email} className="flex flex-wrap items-center gap-2 py-3">
                  <div className="min-w-0 flex-auto basis-48">
                    <p className="break-all font-medium">{person.email}</p>
                    {row && (
                      <p
                        className={
                          'mt-1 text-xs ' +
                          (row.action === 'blocked' ? 'text-red-700' : 'text-gray-600')
                        }
                      >
                        {row.name && row.name + ' · '}
                        {row.reason} {row.warning}
                      </p>
                    )}
                    {person.orgRole === 'admin' && (
                      <p className="mt-1 text-xs text-amber-800">
                        Organisation admin — can establish initial Organisation Administrator access in connected products.
                      </p>
                    )}
                    {person.role === 'admin' && (
                      <p className="mt-1 text-xs text-amber-800">
                        Team admin — can manage this team and its members.
                      </p>
                    )}
                  </div>
                  <SelectField
                    aria-label={'Organisation role for ' + person.email}
                    value={person.orgRole ?? 'member'}
                    onChange={(e) =>
                      edit({
                        people: f.people.map((p, j) =>
                          j === i
                            ? { ...p, orgRole: e.target.value as 'member' | 'admin' }
                            : p,
                        ),
                      })
                    }
                  >
                    <option value="member">Org member</option>
                    <option value="admin">Organisation admin</option>
                  </SelectField>
                  <SelectField
                    aria-label={'Role for ' + person.email}
                    value={person.role}
                    onChange={(e) =>
                      edit({
                        people: f.people.map((p, j) =>
                          j === i ? { ...p, role: e.target.value as Person['role'] } : p,
                        ),
                      })
                    }
                  >
                    <option value="member">Team member</option>
                    <option value="admin">Team admin</option>
                  </SelectField>
                  <Button
                    variant="ghost"
                    aria-label={'Remove ' + person.email}
                    onClick={() => {
                      edit({ people: f.people.filter((p) => p !== person) });
                      document.getElementById('emails')?.focus();
                    }}
                  >
                    Remove
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <p className="text-xs leading-5 text-gray-600">
        Existing users get access when you confirm. New users receive an invitation and choose their
        own password. Users added directly to an organisation also join its default team. Each
        product controls what they can do.
      </p>
    </div>
  );
}
