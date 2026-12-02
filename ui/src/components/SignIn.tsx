import { useState, type FormEvent } from "react";
import { signIn } from "../lib/launch";

/** Token sign-in for starting and controlling runs. */
export function SignInForm({ onSignedIn }: { onSignedIn?: () => void }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = (event: FormEvent): void => {
    event.preventDefault();
    if (!token.trim()) return;
    setBusy(true);
    setError(undefined);
    signIn(token.trim()).then(
      () => {
        setBusy(false);
        setToken("");
        onSignedIn?.();
      },
      (failure: Error) => {
        setBusy(false);
        setError(failure.message);
      },
    );
  };
  return (
    <form className="signin" onSubmit={submit}>
      <label className="field-label" htmlFor="signin-token">
        Dashboard token
      </label>
      <div className="signin-row">
        <input
          id="signin-token"
          className="field-input mono"
          type="password"
          autoComplete="off"
          spellCheck={false}
          value={token}
          onChange={(event) => setToken(event.target.value)}
          placeholder="Paste the token"
        />
        <button type="submit" className="button is-primary" disabled={busy || !token.trim()}>
          {busy ? "Signing in\u2026" : "Sign in"}
        </button>
      </div>
      {error && <p className="field-error">{error}</p>}
      <p className="field-hint">
        <code>octoswarm serve --allow-launch</code> prints a one-time sign-in link and this token when it starts. The token is also saved in{" "}
        <code>~/.octoswarm/serve/&lt;port&gt;.token</code>.
      </p>
    </form>
  );
}
