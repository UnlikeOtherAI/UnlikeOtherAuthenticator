import {
  createContext,
  useContext,
  useEffect,
  useState,
  type PropsWithChildren,
} from 'react';

import type { Form, Result, Review } from './model';

export type OnboardingState = {
  form: Form;
  plan?: Review;
  requestId?: string;
  result?: Result;
  uncertain?: boolean;
  busy?: string;
  step: number;
};

const emptyForm: Form = {
  orgMode: 'existing',
  orgName: '',
  orgDomain: '',
  teamMode: 'existing',
  teamName: '',
  teamDescription: '',
  people: [],
};

const initial: OnboardingState = { form: emptyForm, step: 1 };

const Context = createContext<{
  state: OnboardingState;
  update: (next: OnboardingState) => void;
} | null>(null);

export function OnboardingProvider({ children }: PropsWithChildren) {
  const [state, update] = useState(initial);
  const dirty = Boolean(state.form.start) && !state.result;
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

export function useOnboarding() {
  const value = useContext(Context);
  if (!value) throw new Error('Missing OnboardingProvider');
  return value;
}
