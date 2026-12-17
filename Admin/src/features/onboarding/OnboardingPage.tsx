import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type PropsWithChildren,
} from 'react';
import { useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from '../../components/ui/Button';
import { Card } from '../../components/ui/Card';
import { PageHeader } from '../../components/ui/PageHeader';
import { ApiRequestError } from '../../services/api-client';
import {
  empty,
  peopleFrom,
  onboarding,
  targetError,
  type Form,
  type Review,
  type Result,
} from './model';
import { PeopleStep } from './PeopleStep';
import { TargetStep } from './TargetStep';
import { actionLabel, adminCount, Results, ReviewStep } from './ReviewStep';

const steps = ['Start', 'Organisation and team', 'People and roles', 'Review'];
const options = [
  ['User', 'Give one or more people access to a team.'],
  ['Team', 'Add a team to an organisation. Add people now or later.'],
  ['Organisation', 'Set up an owner and a default team. Add people now or later.'],
] as const;
type State = {
  form: Form;
  plan?: Review;
  requestId?: string;
  result?: Result;
  uncertain?: boolean;
  busy?: string;
  step: number;
};
const initial: State = { form: empty, step: 1 };
const Context = createContext<{ state: State; update: (next: State) => void } | null>(null);

export function OnboardingProvider({ children }: PropsWithChildren) {
  const [state, update] = useState(initial);
  const dirty = !!state.form.start && !state.result;
  useEffect(() => {
    if (!dirty) return;
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault();
      e.returnValue = true;
    }
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  return <Context.Provider value={{ state, update }}>{children}</Context.Provider>;
}

function useOnboarding() {
  const value = useContext(Context);
  if (!value) throw new Error('Missing OnboardingProvider');
  return value;
}

export function OnboardingPage() {
  const { state, update } = useOnboarding();
  const { form, plan, requestId, result, uncertain, busy } = state;
  const [params, setParams] = useSearchParams();
  const requested = Number(params.get('step') ?? state.step);
  const step =
    busy || uncertain
      ? state.step
      : requested === 4 && plan && requestId
        ? 4
        : requested === 3 && !targetError(form) && form.start
          ? 3
          : requested === 2 && form.start
            ? 2
            : 1;
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [checked, setChecked] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const query = useQueryClient();
  const active = useRef(true);
  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);
  useEffect(() => {
    heading.current?.focus();
    setChecked(false);
    setError('');
    setNotice('');
  }, [step, result]);
  useEffect(() => {
    if (error) alert.current?.focus();
  }, [error]);
  function navigate(to: number, next = state) {
    update({ ...next, step: to, busy: undefined });
    if (active.current) setParams({ step: String(to) });
    setChecked(false);
    setError('');
    setNotice('');
  }
  function edit(changes: Partial<Form>) {
    setError('');
    setNotice('');
    setChecked(false);
    update({ form: { ...form, ...changes }, step });
  }
  function reset() {
    if (
      !result &&
      form.start &&
      !window.confirm('Start over? This clears the draft. Nothing has been created or sent.')
    )
      return;
    navigate(1, initial);
  }
  async function review(advance: boolean) {
    const { people, addresses, duplicates } = peopleFrom(form);
    const next = { ...form, people, addresses };
    const base = { form: next, step: 3 };
    setError('');
    setNotice('');
    update(base);
    if (addresses) {
      setError('Check the remaining addresses. Use valid emails and no more than 200 people.');
      return;
    }
    if (duplicates) setNotice(duplicates + ' duplicate addresses skipped.');
    if (!people.length && (form.start === 'User' || (!form.newOrg && !form.newTeam) || !advance)) {
      setError('Add at least one email address.');
      return;
    }
    update({ ...base, busy: 'Checking accounts and service settings…' });
    try {
      const preview = await onboarding.review(next);
      const reviewed = { ...base, plan: preview };
      if (preview.rows.some((r) => r.action === 'blocked')) {
        update(reviewed);
        setError('Resolve or remove the flagged addresses before continuing.');
        return;
      }
      if (advance) navigate(4, { ...reviewed, requestId: crypto.randomUUID() });
      else update(reviewed);
    } catch {
      update(base);
      setError(
        'Could not check this team. Check the service configuration, owner and team, then try again.',
      );
    }
  }
  function completed(outcome: Result) {
    update({ form, step: 4, result: outcome });
    void query.invalidateQueries({ queryKey: ['admin'] });
  }
  async function checkStatus() {
    if (!requestId) return;
    update({ ...state, busy: 'Checking status…' });
    setError('');
    try {
      const response = await onboarding.status(requestId);
      if (response.target) {
        completed({ target: response.target, failed: [], unconfirmed: true });
        return;
      }
      update({ ...state, busy: undefined, uncertain: false });
      setError('No saved run found. You can confirm this same review again.');
    } catch {
      update({ ...state, busy: undefined, uncertain: true });
      setError('Could not check status. Check your connection and try again.');
    }
  }
  async function apply() {
    if (!plan || !requestId || busy) return;
    if (adminCount(plan) && !checked) {
      setError('Confirm the team admins before continuing.');
      return;
    }
    setError('');
    update({ ...state, step: 4, busy: 'Saving the changes you reviewed…' });
    try {
      completed(await onboarding.apply(form, plan.revision, requestId, checked));
    } catch (e) {
      if (e instanceof ApiRequestError && e.status < 500 && e.status !== 409) {
        update({ ...state, step: 4, busy: undefined });
        setError(
          'Could not save this review. Check your admin session, service settings and membership limits.',
        );
        return;
      }
      update({ ...state, step: 4, busy: undefined, uncertain: true });
      setError('We could not confirm what happened. Check the status before trying again.');
    }
  }
  function next() {
    setError('');
    if (step === 1) {
      if (!form.start) {
        setError('Choose what you want to set up.');
        return;
      }
      navigate(2);
      return;
    }
    if (step === 2) {
      const issue = targetError(form);
      if (issue) {
        setError(issue);
        return;
      }
      navigate(3);
      return;
    }
    if (step === 3) {
      void review(true);
      return;
    }
    void apply();
  }
  function retry() {
    if (!result) return;
    const { target, failed } = result;
    const name = form.newOrg ? form.orgName : (form.org?.name ?? '');
    const domain = form.newOrg ? form.service?.id : form.org?.domain;
    navigate(3, {
      step: 3,
      form: {
        ...empty,
        start: 'User',
        org: { id: target.orgId, name, domain, detail: domain ?? '' },
        team: {
          id: target.teamId,
          name: form.newTeam ? form.teamName : (form.team?.name ?? name),
          detail: 'Created or selected in the previous run',
        },
        people: form.people.filter((row) => failed.includes(row.email)),
      },
    });
  }
  const label =
    step === 4 && plan
      ? actionLabel(form, plan)
      : step === 3
        ? !form.people.length &&
          !form.addresses.trim() &&
          form.start !== 'User' &&
          (form.newOrg || form.newTeam)
          ? 'Continue without people'
          : 'Review changes'
        : 'Continue';
  return (
    <>
      <PageHeader
        title="Onboarding"
        description="Set up an organisation or team and give people access."
        actions={
          form.start &&
          !result &&
          !uncertain && (
            <Button disabled={!!busy} onClick={reset}>
              Start over
            </Button>
          )
        }
      />
      <div className="max-w-3xl text-sm text-gray-800">
        {!result && (
          <>
            <ol className="mb-5 hidden items-center gap-3 md:flex">
              {steps.map((name, i) => (
                <li
                  key={name}
                  aria-current={i + 1 === step ? 'step' : undefined}
                  className={
                    'flex items-center gap-2 text-xs font-medium ' +
                    (i + 1 === step ? 'text-indigo-700' : 'text-gray-600')
                  }
                >
                  {i > 0 && <span aria-hidden className="h-px w-5 bg-gray-300" />}
                  <span
                    className={
                      'grid size-6 place-items-center rounded-full ' +
                      (i + 1 === step
                        ? 'bg-indigo-600 text-white'
                        : i + 1 < step
                          ? 'bg-indigo-100 text-indigo-800'
                          : 'bg-gray-200')
                    }
                  >
                    {i + 1}
                  </span>
                  {name}
                </li>
              ))}
            </ol>
            <p className="mb-3 text-xs font-medium text-indigo-700 md:hidden">
              Step {step} of 4 · {steps[step - 1]}
            </p>
          </>
        )}
        <Card>
          <div className="p-4 md:p-6">
            {result ? (
              <Results result={result} reset={reset} retry={retry} />
            ) : (
              <>
                <h2
                  className="mb-4 text-base font-semibold text-gray-900 outline-none"
                  tabIndex={-1}
                  ref={heading}
                >
                  {
                    [
                      'What do you want to set up?',
                      'Choose an organisation and team',
                      'People and roles',
                      'Check before you confirm',
                    ][step - 1]
                  }
                </h2>
                {error && (
                  <p
                    ref={alert}
                    role="alert"
                    tabIndex={-1}
                    className="mb-4 rounded-lg bg-red-50 p-3 text-red-800"
                  >
                    {error}
                  </p>
                )}
                {notice && (
                  <p role="status" className="mb-3 text-gray-600">
                    {notice}
                  </p>
                )}
                <fieldset disabled={!!busy || uncertain} className="min-w-0">
                  {step === 1 && (
                    <fieldset className="space-y-3">
                      <legend className="sr-only">What do you want to set up?</legend>
                      {options.map(([name, description]) => (
                        <label
                          key={name}
                          className={
                            'flex cursor-pointer items-start gap-3 rounded-xl border p-4 ' +
                            (form.start === name
                              ? 'border-indigo-500 bg-indigo-50'
                              : 'border-gray-200 hover:bg-gray-50')
                          }
                        >
                          <input
                            className="mt-1 accent-indigo-600"
                            type="radio"
                            name="start"
                            checked={form.start === name}
                            onChange={() => edit({ start: name })}
                          />
                          <span>
                            <strong className="font-medium text-gray-900">{name}</strong>
                            <span className="mt-1 block text-sm text-gray-600">{description}</span>
                          </span>
                        </label>
                      ))}
                      <p className="pt-2 text-xs text-gray-600">
                        Nothing is created or sent until you confirm on Review.
                      </p>
                    </fieldset>
                  )}
                  {step === 2 && <TargetStep form={form} edit={edit} />}
                  {step === 3 && (
                    <PeopleStep
                      form={form}
                      edit={edit}
                      add={() => void review(false)}
                      review={plan}
                      back={() => navigate(2)}
                    />
                  )}
                  {step === 4 && plan && (
                    <ReviewStep
                      form={form}
                      plan={plan}
                      go={(to) => navigate(to)}
                      checked={checked}
                      confirm={setChecked}
                    />
                  )}
                </fieldset>
              </>
            )}
          </div>
          {!result && (
            <div className="flex flex-col-reverse gap-3 border-t border-gray-200 bg-gray-50 p-4 md:flex-row md:items-center md:justify-between md:px-6">
              {busy ? (
                <p role="status">{busy}</p>
              ) : uncertain ? (
                <Button variant="primary" onClick={() => void checkStatus()}>
                  Check status
                </Button>
              ) : (
                <>
                  {step > 1 ? (
                    <Button className="min-h-11" onClick={() => navigate(step - 1)}>
                      Back
                    </Button>
                  ) : (
                    <span />
                  )}
                  <Button
                    className="h-auto min-h-11 max-w-full whitespace-normal py-2"
                    variant="primary"
                    onClick={next}
                  >
                    {label}
                  </Button>
                </>
              )}
            </div>
          )}
        </Card>
      </div>
    </>
  );
}
