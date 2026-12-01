"use client";

import { useCallback, useEffect, useRef, useState } from "react";

interface Inv {
  invite_id: string;
  creator: { id: string; name: string; email: string };
  campaign: string;
  state: string;
  outcome: string | null;
  agreed_fee: number | null;
  current_offer: number;
  max_counter_sent: boolean;
  clarifications_sent: number;
  reminder_sent: boolean;
  opted_out: boolean;
}
interface Mail {
  id?: string;
  to: string;
  subject: string;
  body: string;
  kind: string;
  invite_id?: string | null;
  delivery?: string;
  delivery_note?: string;
  created_at?: string;
}
interface Problem {
  code: string;
  message: string;
}
interface RunData {
  run_id: string;
  status: string;
  created_at?: string;
  invitations: Inv[];
  outbox: Mail[];
  summary: { to: string; subject: string; body: string; lines: string[] } | null;
  problems: Problem[];
  settings?: { reminder_after_min: number; final_after_min: number; dry_run: boolean };
  invitations_detail?: {
    invite_id: string;
    creator: { name: string };
    transcript: { direction: "in" | "out"; at: string; subject?: string; body: string }[];
  }[];
}
interface Health {
  store?: string;
  llm_provider?: string;
  email_mode?: string;
  commit?: string | null;
  version?: string;
  mailbox?: string;
}

const inr = (n: number | null | undefined) => (n === null || n === undefined ? "–" : "₹" + Math.round(n).toLocaleString("en-IN"));

export default function Home() {
  const [health, setHealth] = useState<Health | null>(null);
  const [run, setRun] = useState<RunData | null>(null);
  const [problems, setProblems] = useState<{ problems: Problem[]; notified: string[]; emails: Mail[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [dry, setDry] = useState(false);
  const [reminder, setReminder] = useState("");
  const [finalMin, setFinalMin] = useState("");
  const [over, setOver] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [replies, setReplies] = useState<Record<string, string>>({});
  const [recent, setRecent] = useState<{ run_id: string; created_at: string; status: string; invitations: number }[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);

  const flash = (m: string) => {
    setToast(m);
    setTimeout(() => setToast(null), 4000);
  };

  const loadRun = useCallback(async (id: string) => {
    try {
      const r = await fetch(`/api/runs/${encodeURIComponent(id)}`, { cache: "no-store" });
      const j = await r.json();
      if (j.ok) {
        setRun(j);
        if (j.status === "invalid") setProblems({ problems: j.problems, notified: [], emails: j.outbox });
      }
    } catch {
      /* keep the last view */
    }
  }, []);

  const loadRecent = useCallback(async () => {
    try {
      const j = await (await fetch("/api/runs", { cache: "no-store" })).json();
      if (j.ok) setRecent(j.runs);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    fetch("/api/health", { cache: "no-store" })
      .then((r) => r.json())
      .then(setHealth)
      .catch(() => undefined);
    loadRecent();
    const id = new URLSearchParams(window.location.search).get("run");
    if (id) loadRun(id);
  }, [loadRun, loadRecent]);

  useEffect(() => {
    if (!run || run.status === "invalid") return;
    const t = setInterval(() => loadRun(run.run_id), 5000);
    return () => clearInterval(t);
  }, [run, loadRun]);

  const selectRun = (id: string) => {
    window.history.replaceState(null, "", `?run=${id}`);
    setProblems(null);
    loadRun(id);
  };

  async function upload(file: File) {
    setBusy(true);
    setProblems(null);
    try {
      const fd = new FormData();
      fd.append("file", file);
      if (dry) fd.append("dry_run", "true");
      if (reminder) fd.append("reminder_after_minutes", reminder);
      if (finalMin) fd.append("final_after_minutes", finalMin);
      const r = await fetch("/api/outreach", { method: "POST", body: fd });
      const j = await r.json();
      if (r.status === 422) {
        setRun(null);
        setProblems({ problems: j.problems, notified: j.manager_notified || [], emails: j.emails || [] });
        flash("The file has problems. Nothing was sent to creators.");
      } else if (!j.ok) {
        setRun(null);
        setProblems({ problems: [{ code: j.error, message: j.message }], notified: [], emails: [] });
      } else {
        window.history.replaceState(null, "", `?run=${j.run_id}`);
        await loadRun(j.run_id);
        flash(`Run started: ${j.invitations.length} invitation(s), ${j.emails.length} email(s) created.`);
      }
      loadRecent();
    } catch (e) {
      flash(`Upload failed: ${(e as Error).message}`);
    } finally {
      setBusy(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  async function simulate(inv: Inv) {
    const body = (replies[inv.invite_id] || "").trim();
    if (!body || !run) return;
    setBusy(true);
    try {
      const r = await fetch("/api/inbound", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ run_id: run.run_id, invite_id: inv.invite_id, body }),
      });
      const j = await r.json();
      if (j.ok) {
        flash(`${inv.invite_id}: ${j.action || "processed"} (${j.emails.length} email(s))`);
        setReplies((s) => ({ ...s, [inv.invite_id]: "" }));
      } else flash(j.message || j.error);
      await loadRun(run.run_id);
    } finally {
      setBusy(false);
    }
  }

  async function advance() {
    if (!run) return;
    setBusy(true);
    try {
      const r = await fetch(`/api/runs/${run.run_id}/advance`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ force: true }),
      });
      const j = await r.json();
      flash(j.ok ? `Time moved forward: ${j.emails.length} new email(s).` : j.message);
      await loadRun(run.run_id);
    } finally {
      setBusy(false);
    }
  }

  const outcomeBadge = (i: Inv) =>
    i.outcome ? <span className={`badge b-${i.outcome}`}>{i.outcome}</span> : <span className="badge b-open">AWAITING REPLY</span>;

  return (
    <main className="wrap">
      <header className="top">
        <div>
          <h1>
            <span>Glowleaf</span> Creator Outreach
          </h1>
          <p className="sub">Upload a roster. Every creator ends up confirmed or clearly accounted for, with one summary at the end.</p>
        </div>
        <div className="row">
          {health && (
            <>
              <span className="pill">store: {health.store}</span>
              <span className="pill">email: {health.email_mode}</span>
              <span className="pill">classifier: {health.llm_provider === "none" ? "heuristic" : `${health.llm_provider} + guards`}</span>
              <span className="pill">commit: {(health.commit || "local").slice(0, 7)}</span>
            </>
          )}
        </div>
      </header>

      <section className="how" aria-label="How it works">
        <div>
          <b>1 · Upload</b>Roster xlsx is validated. Any problem: nothing goes to creators, the manager is told.
        </div>
        <div>
          <b>2 · Invite</b>Each creator gets an <code>[INV-xxx]</code> email offering their standard fee.
        </div>
        <div>
          <b>3 · Read replies</b>AI only reads the reply; code makes every decision and never goes above the approved max.
        </div>
        <div>
          <b>4 · Chase</b>One reminder, then NO_RESPONSE. Exclusivity or ad-usage asks go to the manager as an ESCALATION.
        </div>
        <div>
          <b>5 · Report</b>One <code>Creator outreach summary</code> email when every invitation is closed.
        </div>
      </section>

      <section className="panel">
        <h2>Upload a roster</h2>
        <div
          className={`drop ${over ? "over" : ""}`}
          onClick={() => fileRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setOver(true);
          }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setOver(false);
            const f = e.dataTransfer.files?.[0];
            if (f) upload(f);
          }}
        >
          <p style={{ margin: 0 }}>
            <strong>Drop the Excel roster here</strong> or <u>choose a file</u>
          </p>
          <p className="muted" style={{ margin: "4px 0 0" }}>
            Sheets <code>Creators</code> and <code>Invitations</code>, same columns as the template.
          </p>
          <input
            ref={fileRef}
            type="file"
            accept=".xlsx,.xls,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            hidden
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) upload(f);
            }}
          />
        </div>
        <div className="row" style={{ marginTop: 12, justifyContent: "space-between" }}>
          <div className="row">
            <label className="check">
              <input type="checkbox" checked={dry} onChange={(e) => setDry(e.target.checked)} /> Dry run (outbox only, no real email)
            </label>
            <label className="check">
              Reminder after <input type="number" min={1} placeholder="15" value={reminder} onChange={(e) => setReminder(e.target.value)} /> min
            </label>
            <label className="check">
              Close after <input type="number" min={1} placeholder="30" value={finalMin} onChange={(e) => setFinalMin(e.target.value)} /> min
            </label>
          </div>
          <div className="row">
            <a className="btn ghost" href="/sample/Glowleaf_Sample_Input.xlsx" download>
              Download sample file
            </a>
            <a className="btn ghost" href="/sample/Glowleaf_Input_Template.xlsx" download>
              Blank template
            </a>
          </div>
        </div>
        {busy && <p className="muted">Working…</p>}
      </section>

      {problems && (
        <section className="panel">
          <div className="problems" role="alert">
            <h3>The file could not be processed. Nothing was sent to creators.</h3>
            <ol>
              {problems.problems.map((p, i) => (
                <li key={i}>
                  {p.message} <span className="kind">({p.code})</span>
                </li>
              ))}
            </ol>
            <p className="muted" style={{ marginBottom: 0 }}>
              {problems.notified.length
                ? `The manager was emailed the problem list: ${problems.notified.join(", ")}.`
                : problems.emails.length
                  ? "The manager was emailed the problem list."
                  : "No valid manager email was found, so the problems are shown here only."}
            </p>
          </div>
        </section>
      )}

      {run && run.status !== "invalid" && (
        <>
          <section className="panel">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <h2 style={{ margin: 0 }}>
                Run <code>{run.run_id}</code>{" "}
                <span className={`badge ${run.status === "complete" ? "b-CONFIRMED" : "b-open"}`}>{run.status.replace("_", " ").toUpperCase()}</span>
              </h2>
              <div className="row">
                <span className="muted">Auto-refreshes every 5 s</span>
                <button onClick={advance} disabled={busy || run.status !== "in_progress"} title="Simulate the reminder / no-response timers">
                  Advance time ⏩
                </button>
              </div>
            </div>
            <div className="tablewrap" style={{ marginTop: 10 }}>
              <table>
                <thead>
                  <tr>
                    <th>Invite</th>
                    <th>Creator</th>
                    <th>State</th>
                    <th>Outcome</th>
                    <th>Fee</th>
                    <th style={{ minWidth: 260 }}>Simulate creator reply</th>
                  </tr>
                </thead>
                <tbody>
                  {run.invitations.map((i) => (
                    <tr key={i.invite_id}>
                      <td>
                        <strong>{i.invite_id}</strong>
                        <div className="muted">{i.campaign}</div>
                      </td>
                      <td>
                        {i.creator.name}
                        <div className="muted">{i.creator.email}</div>
                      </td>
                      <td>
                        {i.state === "terminal" ? "closed" : "awaiting reply"}
                        <div className="muted">
                          {[i.reminder_sent && "reminded", i.max_counter_sent && "final offer sent", i.clarifications_sent > 0 && "clarified", i.opted_out && "opted out"]
                            .filter(Boolean)
                            .join(" · ")}
                        </div>
                      </td>
                      <td>{outcomeBadge(i)}</td>
                      <td>{i.outcome === "CONFIRMED" ? inr(i.agreed_fee) : <span className="muted">offer {inr(i.current_offer)}</span>}</td>
                      <td>
                        {i.state === "terminal" ? (
                          <span className="muted">Closed. Further replies are recorded only.</span>
                        ) : (
                          <div className="simulate">
                            <textarea
                              placeholder='e.g. "Yes, happy to do it" or "I charge ₹15,000"'
                              value={replies[i.invite_id] || ""}
                              onChange={(e) => setReplies((s) => ({ ...s, [i.invite_id]: e.target.value }))}
                            />
                            <button className="ghost" disabled={busy || !(replies[i.invite_id] || "").trim()} onClick={() => simulate(i)}>
                              Send as creator
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>

          <div className="grid2">
            <section className="panel">
              <h2>Outbox ({run.outbox.length})</h2>
              {run.outbox
                .slice()
                .reverse()
                .map((m, idx) => (
                  <details className="mail" key={m.id || idx}>
                    <summary>
                      <span className="subj">{m.subject}</span>
                      <span className="kind">{m.kind}</span>
                      <span className="muted">→ {m.to}</span>
                      {m.delivery && (
                        <span className="pill" title={m.delivery_note || ""}>
                          {m.delivery}
                        </span>
                      )}
                    </summary>
                    <pre>{m.body}</pre>
                  </details>
                ))}
            </section>
            <section className="panel">
              <h2>Manager summary</h2>
              {run.summary ? (
                <>
                  <p className="muted">
                    Subject <code>{run.summary.subject}</code> → {run.summary.to}
                  </p>
                  <div className="summary">{run.summary.lines.join("\n")}</div>
                </>
              ) : (
                <p className="muted">Sent once, when every invitation is CONFIRMED, DECLINED, NO_RESPONSE or ESCALATED.</p>
              )}
              <h2 style={{ marginTop: 18 }}>Conversations</h2>
              <p className="muted" style={{ marginTop: -4 }}>
                Every email in and out, per invitation. Replies read from the mailbox show as ← creator.
              </p>
              {(run.invitations_detail || []).map((d) => (
                <details className="mail" key={d.invite_id} data-conv={d.invite_id}>
                  <summary>
                    <span className="subj">{d.invite_id}</span>
                    <span className="muted">{d.creator.name}</span>
                    <span className="kind">{d.transcript.length} message(s)</span>
                  </summary>
                  <div style={{ padding: "6px 10px" }}>
                    {d.transcript.map((t, k) => (
                      <div key={k} className={`msg msg-${t.direction}`}>
                        <div className="kind">
                          {t.direction === "in" ? "← creator" : "→ Glowleaf"} · {new Date(t.at).toLocaleTimeString()}
                          {t.subject ? ` · ${t.subject}` : ""}
                        </div>
                        <div style={{ whiteSpace: "pre-wrap" }}>{t.direction === "in" ? t.body : t.body.split("\n").slice(0, 4).join("\n") + (t.body.split("\n").length > 4 ? " …" : "")}</div>
                      </div>
                    ))}
                  </div>
                </details>
              ))}
            </section>
          </div>
        </>
      )}

      <section className="panel">
        <h2>Recent runs</h2>
        {recent.length === 0 ? (
          <p className="muted">No runs yet. Upload the sample file to try it.</p>
        ) : (
          <div className="tablewrap">
            <table>
              <tbody>
                {recent.map((r) => (
                  <tr key={r.run_id}>
                    <td>
                      <a href={`?run=${r.run_id}`} onClick={(e) => { e.preventDefault(); selectRun(r.run_id); }}>
                        <code>{r.run_id}</code>
                      </a>
                    </td>
                    <td>{r.status}</td>
                    <td>{r.invitations} invitation(s)</td>
                    <td className="muted">{new Date(r.created_at).toLocaleString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="muted" style={{ marginBottom: 0 }}>
          API: <code>POST /api/outreach</code> · <code>POST /api/inbound</code> · <code>GET /api/runs/:id</code> · <code>POST /api/runs/:id/advance</code> ·{" "}
          <a href="/api/health">/api/health</a>
        </p>
      </section>
      {toast && <div className="toast">{toast}</div>}
    </main>
  );
}
