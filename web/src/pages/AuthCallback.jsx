import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Spinner } from "../components/Spinner.jsx";
import { useAuth } from "../lib/auth.jsx";
import { useToast } from "../components/Toast.jsx";

/** Completes the fragment-based OAuth handoff without putting session tokens in the URL. */
export function AuthCallback() {
  const { exchangeOAuthCode } = useAuth();
  const navigate = useNavigate();
  const toast = useToast();
  const started = useRef(false);
  const [error, setError] = useState(null);

  useEffect(() => {
    // React StrictMode replays effects in development; the code itself is single-use.
    if (started.current) return;
    started.current = true;

    const params = new URLSearchParams(window.location.hash.replace(/^#/, ""));
    const code = params.get("code");
    const providerError = params.get("error");
    // Remove the one-time credential from browser history before doing any network work.
    window.history.replaceState(null, document.title, window.location.pathname);

    if (providerError || !code) {
      setError(providerError
        ? `Sign-in was not completed (${providerError}). Please try again.`
        : "The sign-in callback is missing its one-time code. Please try again.");
      return;
    }

    (async () => {
      try {
        await exchangeOAuthCode(code);
        toast.success("Welcome to SpecForge");
        navigate("/app", { replace: true });
      } catch {
        setError("This sign-in link is invalid or has expired. Please try again.");
      }
    })();
  }, [exchangeOAuthCode, navigate, toast]);

  return (
    <div className="page">
      <div className="card auth-card">
        <h1>Completing sign in</h1>
        {error ? (
          <>
            <p className="field-error" role="alert">{error}</p>
            <Link className="btn btn-primary" to="/login" replace>Back to sign in</Link>
          </>
        ) : (
          <Spinner label="Signing you in securely…" />
        )}
      </div>
    </div>
  );
}
