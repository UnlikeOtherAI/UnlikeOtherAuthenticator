import { Button } from '../../components/ui/Button';
import { FieldShell, TextField, TextAreaField } from '../../components/ui/FormFields';
import { SearchCombobox } from './SearchCombobox';
import type { Edit, Form } from './model';

export function TargetStep({ form: f, edit }: { form: Form; edit: Edit }) {
  const clearTeams = { team: undefined, newTeam: false, teamName: '', description: '' };
  return (
    <div className="space-y-5">
      {f.newOrg ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold">New organisation</h3>
            <Button onClick={() => edit({ newOrg: false, ...clearTeams })}>
              Use an existing organisation
            </Button>
          </div>
          <FieldShell label="Organisation name">
            <TextField
              value={f.orgName}
              maxLength={100}
              onChange={(e) => edit({ orgName: e.target.value })}
            />
          </FieldShell>
          <SearchCombobox
            label="Website service"
            kind="service"
            hint="Search registered services"
            value={f.service}
            onSelect={(service) => edit({ service, owner: undefined })}
          />
          <p className="text-xs text-gray-600">
            Choose the service people sign into. The product may also need to connect this
            organisation to a workspace.
          </p>
          {f.service && (
            <>
              <SearchCombobox
                key={f.service.id}
                label="Owner"
                kind="owner"
                domain={f.service.id}
                hint="Search by name or email"
                value={f.owner}
                onSelect={(owner) => edit({ owner })}
              />
              <p className="text-xs text-gray-600">
                Choose an existing account. The owner controls the organisation and its default
                team.
              </p>
            </>
          )}
        </div>
      ) : (
        <SearchCombobox
          label="Organisation"
          kind="organisation"
          hint="Search by name, slug, service or owner email"
          value={f.org}
          onSelect={(org) => edit({ org, ...clearTeams })}
          onCreate={(name) =>
            edit({ org: undefined, newOrg: true, orgName: name.slice(0, 100), ...clearTeams })
          }
        />
      )}
      {(f.org || f.newOrg) && (
        <div className="space-y-4 border-t border-gray-200 pt-5">
          {f.newOrg ? (
            <fieldset className="space-y-2">
              <legend className="mb-2 font-medium">Team</legend>
              {[false, true].map((add) => (
                <label key={String(add)} className="flex items-start gap-2">
                  <input
                    type="radio"
                    name="newTeam"
                    className="mt-1"
                    checked={f.newTeam === add}
                    onChange={() => edit({ newTeam: add })}
                  />
                  {add
                    ? 'Also create another team for the people you add'
                    : 'Use the default team, named after the organisation'}
                </label>
              ))}
            </fieldset>
          ) : !f.newTeam ? (
            <SearchCombobox
              key={f.org?.id}
              label="Team"
              kind="team"
              orgId={f.org?.id}
              hint="Search teams in this organisation"
              value={f.team}
              onSelect={(team) => edit({ team })}
              onCreate={(name) =>
                edit({ team: undefined, newTeam: true, teamName: name.slice(0, 100) })
              }
            />
          ) : (
            <Button onClick={() => edit({ newTeam: false })}>Use an existing team</Button>
          )}
          {f.newTeam && (
            <>
              <FieldShell label="Team name">
                <TextField
                  maxLength={100}
                  value={f.teamName}
                  onChange={(e) => edit({ teamName: e.target.value })}
                />
              </FieldShell>
              <FieldShell label="Description (optional)">
                <TextAreaField
                  rows={2}
                  maxLength={500}
                  value={f.description}
                  onChange={(e) => edit({ description: e.target.value })}
                />
              </FieldShell>
            </>
          )}
        </div>
      )}
    </div>
  );
}
