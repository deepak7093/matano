import React, { useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import { callback, login, type Config } from "./auth.js";
import "./style.css";
import { jsonRequest, type Organization, type Installation, type AccessToken } from "./client.js";
const tabs = [
  "Overview",
  "Log Explorer",
  "Alerts",
  "Sources",
  "Detections",
  "Deployments",
  "Members",
  "Billing",
] as const;
function App() {
  const generation = useRef(0);
  const [config, setConfig] = useState<Config>();
  const [token, setToken] = useState<string>();
  const [organizations, setOrganizations] = useState<Organization[]>([]);
  const [tenant, setTenant] = useState("");
  const [installations, setInstallations] = useState<Installation[]>([]);
  const [tab, setTab] = useState<(typeof tabs)[number]>("Overview");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [output, setOutput] = useState<unknown>();
  const [name, setName] = useState("");
  const [account, setAccount] = useState("");
  const [region, setRegion] = useState("us-east-1");
  const [roleArn, setRoleArn] = useState("");
  const [stackArn, setStackArn] = useState("");
  const [sql, setSql] = useState(
    "SELECT * FROM matano_alerts WHERE ts > current_timestamp - interval '1' day LIMIT 100",
  );
  const [query, setQuery] = useState("");
  const [files, setFiles] = useState(
    '{\n  "matano.config.yml": "aws:\\n  account: \\\"123456789012\\\"\\n  region: us-east-1\\n"\n}',
  );
  const [revision, setRevision] = useState("");
  const [release, setRelease] = useState("");
  const [target, setTarget] = useState("main");
  const [proposals, setProposals] = useState<Record<string, unknown>[]>([]);
  const [inviteTenant, setInviteTenant] = useState("");
  const [inviteToken, setInviteToken] = useState("");
  const [memberId, setMemberId] = useState("");
  const [email, setEmail] = useState("");
  const [memberRole, setMemberRole] = useState("analyst");
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [title, setTitle] = useState("");
  const [comment, setComment] = useState("");
  const install = installations[0];
  const organization = organizations.find((o) => o.id === tenant);
  async function request(url: string, method = "GET", body?: unknown, auth = token) {
    const epoch = generation.current;
    const value = await jsonRequest<any>(url, method, body, auth);
    if (epoch !== generation.current)
      throw new Error("Workspace changed. Repeat the request in the current workspace.");
    return value;
  }
  const control = (path: string, method = "GET", body?: unknown) =>
    request(new URL(path, config!.controlApi).href, method, body);
  const base = `v1/organizations/${tenant}`;
  async function data(path: string, method = "GET", body?: unknown) {
    const epoch = generation.current;
    if (!install) throw new Error("Connect an AWS account first.");
    const access: AccessToken = await control(`${base}/installations/${install.id}/access-token`);
    if (epoch !== generation.current) throw new Error("Workspace changed.");
    return request(new URL(path, access.endpoint).href, method, body, access.token);
  }
  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      const result = await fn();
      setOutput(result);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    fetch("/config.json")
      .then((r) => {
        if (!r.ok) throw new Error("Configure the portal before signing in.");
        return r.json();
      })
      .then(async (c) => {
        setConfig(c);
        setToken(await callback(c));
      })
      .catch((e) => setError(e.message));
  }, []);
  useEffect(() => {
    if (token && config)
      run(async () => {
        const values = await control("v1/organizations");
        setOrganizations(values);
        setTenant(values[0]?.id ?? "");
        return undefined;
      });
  }, [token, config]);
  useEffect(() => {
    setOutput(undefined);
    setQuery("");
    setFiles("{}");
    setProposals([]);
    setRevision("");
    setSecretValue("");
    if (tenant)
      run(async () => {
        const values = await control(`${base}/installations`);
        setInstallations(values);
        return undefined;
      });
  }, [tenant]);
  useEffect(() => {
    setOutput(undefined);
    setError("");
  }, [tab]);
  const button = (label: string, fn: () => Promise<unknown>) => (
    <button disabled={busy} onClick={() => run(fn)}>
      {label}
    </button>
  );
  if (!token)
    return (
      <main className="welcome">
        <div className="brand">◈ MATANO</div>
        <p className="eyebrow">YOUR SECURITY LAKE. YOUR AWS ACCOUNT.</p>
        <h1>
          One workspace.
          <br />
          Your data stays yours.
        </h1>
        <p>Connect your security data, investigate alerts, and manage your deployment.</p>
        <button disabled={!config} onClick={() => config && login(config)}>
          Sign in to your workspace →
        </button>
        {error && <p role="alert">{error}</p>}
      </main>
    );
  return (
    <div className="shell">
      <aside>
        <div className="brand">◈ MATANO</div>
        <p className="eyebrow">TENANT CONSOLE</p>
        <select
          aria-label="Workspace"
          value={tenant}
          onChange={(e) => {
            generation.current++;
            setInstallations([]);
            setOutput(undefined);
            setTenant(e.target.value);
          }}
        >
          {organizations.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name}
            </option>
          ))}
        </select>
        <nav>
          {tabs.map((t) => (
            <button key={t} className={tab === t ? "selected" : ""} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </nav>
        <footer>
          Data and processing
          <br />
          in your AWS account.
          <button
            onClick={() => {
              const url = new URL("/logout", config!.cognitoDomain);
              url.search = new URLSearchParams({
                client_id: config!.clientId,
                logout_uri: config!.redirectUri,
              }).toString();
              location.assign(url);
            }}
          >
            Sign out
          </button>
        </footer>
      </aside>
      <main>
        <header>
          <div>
            <p className="eyebrow">
              {organization?.name ?? "WELCOME"} / {organization?.role ?? "NEW WORKSPACE"}
            </p>
            <h1>{tab}</h1>
          </div>
          <span className="badge">{install?.state ?? "Not connected"}</span>
        </header>
        {!organizations.length && (
          <section>
            <h2>Create your workspace</h2>
            <label>
              Name
              <input value={name} onChange={(e) => setName(e.target.value)} />
            </label>
            {button("Create workspace", async () => {
              await control("v1/organizations", "POST", { name });
              const values = await control("v1/organizations");
              setOrganizations(values);
              setTenant(values[0].id);
            })}
          </section>
        )}
        {!organizations.length && (
          <section>
            <h2>Join an existing workspace</h2>
            <label>
              Workspace ID
              <input value={inviteTenant} onChange={(e) => setInviteTenant(e.target.value)} />
            </label>
            <label>
              Invitation token
              <input type="password" value={inviteToken} onChange={(e) => setInviteToken(e.target.value)} />
            </label>
            {button("Accept invitation", async () => {
              await control(`v1/organizations/${inviteTenant}/accept-invitation`, "POST", {
                token: inviteToken,
              });
              setInviteToken("");
              const values = await control("v1/organizations");
              setOrganizations(values);
              setTenant(values[0]?.id ?? "");
            })}
          </section>
        )}
        {error && (
          <div className="error" role="alert">
            {error}
          </div>
        )}
        {busy && <p role="status">Working…</p>}
        {tenant && tab === "Overview" && (
          <>
            <div className="cards">
              <section>
                <p>Deployment</p>
                <h2>{install?.state ?? "Connect AWS"}</h2>
                <small>{install?.account ?? "Tenant-owned account"}</small>
              </section>
              <section>
                <p>Region</p>
                <h2>{install?.region ?? "Not selected"}</h2>
              </section>
              <section>
                <p>Software</p>
                <h2>{install?.version ?? "Not reported"}</h2>
                <small>
                  {install?.lastSeen
                    ? `Last seen ${new Date(install.lastSeen).toLocaleString()}`
                    : "Awaiting heartbeat"}
                </small>
              </section>
            </div>
            <section>
              <h2>Connect your AWS account</h2>
              <p>Activate a subscription in Billing, then register your account.</p>
              <div className="row">
                <label>
                  AWS account
                  <input
                    value={account}
                    onChange={(e) => setAccount(e.target.value)}
                    placeholder="123456789012"
                  />
                </label>
                <label>
                  Region
                  <input value={region} onChange={(e) => setRegion(e.target.value)} />
                </label>
              </div>
              {button("Register account", async () => {
                const value = await control(`${base}/installations`, "POST", { account, region });
                setInstallations([value]);
                return value;
              })}
              <p>
                Install the tenant bootstrap template with the registration values, then verify its outputs.
              </p>
              <label>
                Verification role ARN
                <input value={roleArn} onChange={(e) => setRoleArn(e.target.value)} />
              </label>
              <label>
                Bootstrap stack ARN
                <input value={stackArn} onChange={(e) => setStackArn(e.target.value)} />
              </label>
              {button("Verify installation", async () => {
                const value = await control(`${base}/installations/${install.id}/verify`, "POST", {
                  roleArn,
                  stackArn,
                });
                setInstallations([value]);
                return value;
              })}
              {button("Refresh status", async () => {
                const values = await control(`${base}/installations`);
                setInstallations(values);
              })}
              {install?.state === "validating" &&
                button("Validate recent detection", () => data("v1/installation/validate", "POST"))}
            </section>
          </>
        )}
        {tenant && (tab === "Log Explorer" || tab === "Alerts") && (
          <section>
            <h2>{tab === "Alerts" ? "Recent alerts" : "Query your security lake"}</h2>
            <p>Queries run in your AWS account. Results are delivered directly to this browser.</p>
            <label>
              SQL
              <textarea rows={7} value={sql} onChange={(e) => setSql(e.target.value)} />
            </label>
            <div className="row">
              {button("Run query", async () => {
                const result = await data("v1/queries", "POST", { sql });
                setQuery(result.id);
                return result;
              })}
              {query && button("Check status", () => data(`v1/queries/${query}`))}
              {query && button("Fetch results", () => data(`v1/queries/${query}/results`))}
              {query && button("Cancel", () => data(`v1/queries/${query}/cancel`, "POST"))}
            </div>
            {tab === "Alerts" && (
              <>
                <h2>Investigation notes</h2>
                <label>
                  Title
                  <input value={title} onChange={(e) => setTitle(e.target.value)} />
                </label>
                <label>
                  Notes
                  <textarea value={comment} onChange={(e) => setComment(e.target.value)} />
                </label>
                {button("Save investigation", () =>
                  data("v1/investigation", "POST", { title, content: comment, status: "open" }),
                )}
                {button("List investigations", () => data("v1/investigation"))}
              </>
            )}
          </section>
        )}
        {tenant && (tab === "Sources" || tab === "Detections") && (
          <section>
            <h2>Configuration revisions</h2>
            <p>
              Edit the files for your Matano configuration as a JSON map of paths to file contents. Saving
              creates an immutable revision; deployment requires a separate approval.
            </p>
            <label>
              Files
              <textarea rows={15} value={files} onChange={(e) => setFiles(e.target.value)} />
            </label>
            {button("Save revision", async () => {
              const value = await data("v1/revisions", "POST", { files: JSON.parse(files) });
              setRevision(value.id);
              return value;
            })}
            {button("List revisions", () => data("v1/revisions"))}
            {tab === "Sources" && (
              <>
                <h2>Connector secret</h2>
                <label>
                  Registered secret name
                  <input value={secretName} onChange={(e) => setSecretName(e.target.value)} />
                </label>
                <label>
                  New value
                  <input
                    type="password"
                    autoComplete="off"
                    value={secretValue}
                    onChange={(e) => setSecretValue(e.target.value)}
                  />
                </label>
                {button("Update tenant secret", async () => {
                  const result = await data(`v1/secrets/${encodeURIComponent(secretName)}`, "PUT", {
                    value: secretValue,
                  });
                  setSecretValue("");
                  return result;
                })}
              </>
            )}
          </section>
        )}
        {tenant && tab === "Deployments" && (
          <section>
            <h2>Review before you deploy</h2>
            <label>
              Configuration revision
              <input value={revision} onChange={(e) => setRevision(e.target.value)} />
            </label>
            <label>
              Installed runner release
              <input value={release} onChange={(e) => setRelease(e.target.value)} />
            </label>
            <label>
              Stack
              <select value={target} onChange={(e) => setTarget(e.target.value)}>
                <option value="common">Storage and catalog</option>
                <option value="main">Processing pipeline</option>
              </select>
            </label>
            {button("Prepare change set", () => data("v1/proposals", "POST", { revision, release, target }))}
            {button("Refresh proposals", async () => {
              const values = await data("v1/proposals");
              setProposals(values);
              return undefined;
            })}
            {proposals.map((p) => (
              <article key={String(p.id)}>
                <h3>
                  {String(p.release)} · {String(p.status)}
                </h3>
                <p>Revision {String(p.revision)}</p>
                <pre>{JSON.stringify(p.changes ?? [], null, 2)}</pre>
                {p.status === "ready" &&
                  button("Approve this exact change set", () =>
                    data(`v1/proposals/${p.id}/approve`, "POST", {
                      release: p.release,
                      revision: p.revision,
                      changeSet: p.changeSet,
                      expiresAt: p.expiresAt,
                    }),
                  )}
              </article>
            ))}
          </section>
        )}
        {tenant && tab === "Members" && (
          <section>
            <h2>Workspace access</h2>
            {button("List members", () => control(`${base}/members`))}
            <label>
              Email
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <label>
              Role
              <select value={memberRole} onChange={(e) => setMemberRole(e.target.value)}>
                {["owner", "administrator", "analyst", "viewer", "billing"].map((r) => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            {button("Create invitation", () =>
              control(`${base}/invitations`, "POST", { email, role: memberRole }),
            )}
            <p>Share the invitation token privately with the recipient. It expires after 24 hours.</p>
            <label>
              Member subject ID
              <input value={memberId} onChange={(e) => setMemberId(e.target.value)} />
            </label>
            {button("Update member role", () =>
              control(`${base}/members/${encodeURIComponent(memberId)}`, "PUT", { role: memberRole }),
            )}
            {button("Remove member", () =>
              control(`${base}/members/${encodeURIComponent(memberId)}`, "DELETE"),
            )}
          </section>
        )}
        {tenant && tab === "Billing" && (
          <section>
            <h2>Subscription</h2>
            <p>
              Your subscription covers the software. AWS bills infrastructure and processing directly to your
              account.
            </p>
            {button("View subscription", () => control(`${base}/billing`))}
            {button("Subscribe", async () => {
              const value = await control(`${base}/billing/checkout`, "POST");
              location.assign(value.url);
            })}
            {button("Manage billing", async () => {
              const value = await control(`${base}/billing/portal`, "POST");
              location.assign(value.url);
            })}
          </section>
        )}
        {output !== undefined && (
          <section>
            <h2>Result</h2>
            <pre>{JSON.stringify(output, null, 2)}</pre>
          </section>
        )}
      </main>
    </div>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
