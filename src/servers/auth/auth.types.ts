// NOTE: what the login cookie keeps between the redirect to the provider and the way back
export interface LoginChecks {
  state: string;
  nonce: string;
  verifier: string;
}

export interface LoginStart {
  url: string;
  checks: LoginChecks;
}

// NOTE: why a sign-in did not work, for the UI: the person was not invited, or the sign-in itself failed
export type SignInProblem = 'no_access' | 'failed';

// NOTE: where a step of the sign-in sends the browser, and the value of the cookie it sets, if any
export interface SignInStep {
  url: string;
  cookie?: string;
}
