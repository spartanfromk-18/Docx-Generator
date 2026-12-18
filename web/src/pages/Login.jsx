import { useState } from "react";
import { useNavigate, Link } from "react-router-dom";
import { Button } from "../components/Button.jsx";
import { useAuth } from "../lib/auth.jsx";
import { oauthStartUrl } from "../lib/api.js";
import { useToast } from "../components/Toast.jsx";

/** GitHub/Google sign-in, with explicit development-only demo controls. */
export function Login() {
  const { devLogin } = useAuth();
  const toast = useToast();
  const navigate = useNavigate();
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  const doLogin = async (loginEmail, displayName) => {
    setLoading(true);
    setError(null);
    try {
      await devLogin(loginEmail, displayName);
      toast.success("Welcome to SpecForge");
      navigate("/app", { replace: true });
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="page">
      <div className="card auth-card">
        <h1>Sign in to SpecForge</h1>
        <p className="muted">Use a verified GitHub or Google email. Existing accounts with the same verified email are linked automatically.</p>

        <div className="col gap-8">
          <a className="btn btn-lg" href={oauthStartUrl("github")}>Continue with GitHub</a>
          <a className="btn btn-lg" href={oauthStartUrl("google")}>Continue with Google</a>
        </div>

        {import.meta.env.DEV ? (
          <>
            <div className="divider">or use development login</div>

            <Button
              size="lg"
              className="row"
              style={{ width: "100%", justifyContent: "center" }}
              loading={loading}
              onClick={() => doLogin("demo@specforge.dev", "Dana Demo")}
            >
              ⚡ One-click Demo Login (pre-seeded data)
            </Button>

            <div className="divider">or create your own workspace</div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (email.trim()) doLogin(email.trim(), name.trim() || undefined);
              }}
            >
              <div className="field">
                <label htmlFor="email">Work email</label>
                <input
                  id="email"
                  className="input"
                  type="email"
                  required
                  placeholder="you@company.com"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="email"
                />
                <span className="field-hint">Development only: email is auto-verified and a personal organization is created automatically.</span>
              </div>
              <div className="field">
                <label htmlFor="name">Display name <span className="muted">(optional)</span></label>
                <input id="name" className="input" type="text" placeholder="Dana Demo" value={name} onChange={(e) => setName(e.target.value)} />
              </div>
              {error ? <p className="field-error" role="alert">{error}</p> : null}
              <Button type="submit" variant="primary" loading={loading} style={{ width: "100%", justifyContent: "center" }}>
                Continue with email
              </Button>
            </form>
          </>
        ) : null}

        <p className="muted" style={{ fontSize: 13, marginTop: "var(--space-4)", marginBottom: 0 }}>
          New accounts get 3 free credits exactly once. <Link to="/pricing">See pricing</Link>
        </p>
      </div>
    </div>
  );
}
