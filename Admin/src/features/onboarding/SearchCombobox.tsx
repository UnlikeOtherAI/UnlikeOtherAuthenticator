import { useEffect, useId, useState } from 'react';
import { Button } from '../../components/ui/Button';
import { TextField } from '../../components/ui/FormFields';
import { onboarding, type Choice, type Kind } from './model';

type Props = {
  label: string;
  kind: Kind;
  hint: string;
  value?: Choice;
  orgId?: string;
  domain?: string;
  onSelect: (entry?: Choice) => void;
  onCreate?: (name: string) => void;
};

export function SearchCombobox({
  label,
  kind,
  hint,
  value,
  orgId,
  domain,
  onSelect,
  onCreate,
}: Props) {
  const id = useId();
  const [term, setTerm] = useState('');
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(-1);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ total: number; items: Choice[] } | null>();
  useEffect(() => {
    if (!open || value) return;
    const request = new AbortController();
    const timer = setTimeout(() => {
      onboarding
        .search({ kind, term, orgId, domain }, request.signal)
        .then((data) => {
          if (!request.signal.aborted) setResult(data);
        })
        .catch(() => {
          if (!request.signal.aborted) setResult(null);
        });
    }, 180);
    return () => {
      clearTimeout(timer);
      request.abort();
    };
  }, [term, kind, orgId, domain, open, attempt, value]);
  const items = result?.items ?? [];
  const count = items.length + (result && onCreate ? 1 : 0);
  function choose(index: number) {
    if (index < 0 || !result) return;
    if (index < items.length) onSelect(items[index]);
    else if (index === items.length) onCreate?.(term.trim());
    setOpen(false);
    setTerm('');
    setHighlight(-1);
  }
  function reset() {
    setHighlight(-1);
    setResult(undefined);
  }
  return (
    <div className="min-w-0">
      <label htmlFor={id} className="mb-1.5 block text-sm font-medium text-gray-800">
        {label}
      </label>
      {value ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-indigo-200 bg-indigo-50 p-3">
          <div className="min-w-0 break-words">
            <p className="font-medium text-gray-900">{value.name}</p>
            <p className="mt-1 text-xs text-gray-600">{value.detail}</p>
          </div>
          <Button
            aria-label={'Change ' + label.toLowerCase()}
            onClick={() => {
              onSelect();
              reset();
            }}
          >
            Change
          </Button>
        </div>
      ) : (
        <>
          <TextField
            id={id}
            role="combobox"
            aria-expanded={open}
            aria-controls={id + '-list'}
            aria-autocomplete="list"
            aria-activedescendant={highlight >= 0 ? id + '-' + highlight : undefined}
            value={term}
            placeholder={hint}
            autoComplete="off"
            onFocus={() => {
              reset();
              setOpen(true);
            }}
            onClick={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onChange={(e) => {
              setTerm(e.target.value);
              reset();
              setOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setOpen(false);
                setHighlight(-1);
              }
              if (e.key === 'Enter') {
                e.preventDefault();
                if (open) choose(highlight);
                else setOpen(true);
              }
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setOpen(true);
                const index =
                  e.key === 'ArrowDown'
                    ? Math.min(count - 1, highlight + 1)
                    : Math.max(0, highlight - 1);
                if (!count) return;
                setHighlight(index);
                document.getElementById(id + '-' + index)?.scrollIntoView?.({ block: 'nearest' });
              }
            }}
          />
          {open && (
            <div className="mt-1 rounded-lg border border-gray-200 bg-white shadow-sm">
              <div className="px-3 py-2 text-xs text-gray-600" role="status">
                {result === undefined
                  ? 'Searching…'
                  : result === null
                    ? 'Search failed. Try again or check the service configuration.'
                    : result.total === 0
                      ? 'No matches.'
                      : result.total > items.length
                        ? 'Showing ' +
                          items.length +
                          ' of ' +
                          result.total +
                          '. Type more to narrow the list.'
                        : result.total + ' found'}
              </div>
              <ul
                role="listbox"
                aria-label={label}
                id={id + '-list'}
                className="max-h-60 overflow-auto"
              >
                {Array.from({ length: count }, (_, i) => {
                  const option = items[i];
                  return (
                    <li
                      key={option?.id ?? 'new'}
                      role="option"
                      aria-selected={i === highlight}
                      id={id + '-' + i}
                      className={
                        'cursor-pointer break-words px-3 py-2 hover:bg-gray-50 ' +
                        (highlight === i ? 'bg-indigo-50' : '')
                      }
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => choose(i)}
                    >
                      {option ? (
                        <>
                          <span className="font-medium text-gray-900">{option.name}</span>
                          <span className="block text-xs text-gray-600">{option.detail}</span>
                        </>
                      ) : (
                        <span className="font-medium text-indigo-700">
                          + Create new {kind}
                          {term.trim() ? ' “' + term.trim() + '”' : ''}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
              {result === null && (
                <Button
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    reset();
                    setAttempt(attempt + 1);
                  }}
                >
                  Try again
                </Button>
              )}
            </div>
          )}
          {!open && onCreate && result !== null && (
            <Button
              variant="ghost"
              className="mt-1 text-indigo-700"
              onClick={() => onCreate(term.trim())}
            >
              + Create new {kind}
            </Button>
          )}
        </>
      )}
    </div>
  );
}
