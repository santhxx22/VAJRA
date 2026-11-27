import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import {
  MAX_RETRIES, SENSITIVE, TOOLS, canTransition, nextReady, plan,
  type Run, type RunState, type Step,
} from "@/lib/agent/engine";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Agentic AI – Autonomous Task Manager | Live Console" },
      { name: "description", content: "Type a goal. Watch the agent plan, execute tools, recover from failures and ask before sensitive actions." },
      { property: "og:title", content: "Agentic AI – Autonomous Task Manager" },
      { property: "og:description", content: "Understand → Plan → Validate → Execute → Monitor → Recover → Approve → Report." },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Index,
});

const PIPE = ["Understand", "Plan", "Validate", "Execute", "Monitor", "Recover", "Approve", "Report"];
const EXAMPLES = [
  "Plan tomorrow's team meeting and email the agenda to everyone",
  "Prioritise my project tasks and give me a report",
  "Review pending work, build an agenda and notify the team",
];
const STORE = "agentic.runs.v1";
const PREFS = "agentic.prefs.v1";

const stateTone: Record<RunState, string> = {
  Queued: "text-muted-foreground", Planning: "text-accent", Running: "text-accent",
  "Awaiting Approval": "text-warning", Completed: "text-success",
  "Partially Completed": "text-warning", Failed: "text-destructive", Cancelled: "text-muted-foreground",
};

function Index() {
  const [goal, setGoal] = useState(EXAMPLES[0]!);
  const [inject, setInject] = useState(false);
  const [runs, setRuns] = useState<Run[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [autoApprove, setAutoApprove] = useState(false);
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    try {
      const r = JSON.parse(localStorage.getItem(STORE) ?? "[]") as Run[];
      setRuns(r); if (r[0]) setActiveId(r[0].id);
      setAutoApprove(JSON.parse(localStorage.getItem(PREFS) ?? "{}").autoApproveReports ?? false);
    } catch { /* ignore */ }
  }, []);
  useEffect(() => { localStorage.setItem(STORE, JSON.stringify(runs.slice(0, 20))); }, [runs]);
  useEffect(() => { localStorage.setItem(PREFS, JSON.stringify({ autoApproveReports: autoApprove })); }, [autoApprove]);

  const run = runs.find((r) => r.id === activeId);

  const update = (id: string, fn: (r: Run) => Run) =>
    setRuns((rs) => rs.map((r) => (r.id === id ? fn(structuredClone(r)) : r)));

  const log = (r: Run, msg: string, kind: Run["log"][0]["kind"] = "info") => r.log.push({ t: Date.now(), msg, kind });
  const go = (r: Run, to: RunState) => {
    if (!canTransition(r.state, to)) { log(r, `Blocked invalid transition ${r.state} → ${to}`, "err"); return; }
    log(r, `State: ${r.state} → ${to}`); r.state = to;
  };

  // Orchestrator tick: executes one step per tick.
  const tick = (id: string) => {
    let again = false;
    update(id, (r) => {
      if (r.state === "Planning") { go(r, "Running"); again = true; return r; }
      if (r.state !== "Running") return r;
      const step = nextReady(r.steps);
      if (!step) {
        const failed = r.steps.some((s) => s.status === "failed" || s.status === "skipped");
        r.report = buildReport(r);
        go(r, failed ? (r.steps.some((s) => s.status === "done") ? "Partially Completed" : "Failed") : "Completed");
        return r;
      }
      if (SENSITIVE.includes(step.tool) && step.status === "pending" && !(step as Step & { approved?: boolean }).approved) {
        log(r, `Safety Gate: "${step.title}" needs human approval`, "warn");
        go(r, "Awaiting Approval"); return r;
      }
      const ctx = Object.fromEntries(r.steps.filter((s) => s.status === "done").map((s) => [s.tool, s.output]));
      step.attempts++;
      try {
        if (r.injectFailure && step.tool === "create_agenda") throw new Error("Calendar service timeout");
        step.output = TOOLS[step.tool](ctx, r.goal);
        step.status = "done";
        log(r, `✓ ${step.tool}() succeeded`, "ok");
      } catch (e) {
        const msg = (e as Error).message;
        if (step.attempts <= MAX_RETRIES) {
          log(r, `✗ ${step.tool}() failed: ${msg} — retry ${step.attempts}/${MAX_RETRIES}`, "warn");
        } else {
          step.status = "failed"; step.error = msg;
          log(r, `✗ ${step.tool}() gave up after ${MAX_RETRIES} retries. Saving completed work.`, "err");
          r.steps.forEach((s) => { if (s.status === "pending") s.status = "skipped"; });
        }
      }
      again = true; return r;
    });
    timer.current = setTimeout(() => { if (again) tick(id); }, 650);
  };

  const submit = () => {
    if (!goal.trim()) return;
    const id = `TASK-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;
    const r: Run = { id, goal: goal.trim(), state: "Queued", steps: [], log: [], createdAt: Date.now(), injectFailure: inject };
    log(r, `POST /task/submit → ${id}`);
    go(r, "Planning");
    r.steps = plan(r.goal);
    log(r, `Planner produced ${r.steps.length} steps with dependencies`, "ok");
    setRuns((rs) => [r, ...rs]); setActiveId(id);
    setTimeout(() => tick(id), 700);
  };

  const approve = () => {
    if (!run) return;
    update(run.id, (r) => {
      const s = nextReady(r.steps) as Step & { approved?: boolean };
      if (s) s.approved = true;
      log(r, `POST /task/${r.id}/approve — human approved "${s?.title}"`, "ok");
      go(r, "Running"); return r;
    });
    setTimeout(() => tick(run.id), 300);
  };
  const cancel = () => {
    if (!run) return;
    if (timer.current) clearTimeout(timer.current);
    update(run.id, (r) => { log(r, `POST /task/${r.id}/cancel`, "warn"); go(r, "Cancelled"); r.report = buildReport(r); return r; });
  };

  const ask = () => {
    const q = question.toLowerCase();
    if (!run) return setAnswer("No runs yet.");
    const pending = run.steps.filter((s) => ["pending", "skipped", "blocked"].includes(s.status));
    const done = run.steps.filter((s) => s.status === "done");
    if (/pending|left|remain/.test(q)) setAnswer(pending.length ? `Still pending: ${pending.map((s) => s.title).join(", ")}.` : "Nothing pending — everything is done.");
    else if (/done|complete|finish/.test(q)) setAnswer(`Completed: ${done.map((s) => s.title).join(", ") || "none yet"}.`);
    else if (/fail|error/.test(q)) setAnswer(run.steps.find((s) => s.error)?.error ?? "No failures in this run.");
    else setAnswer(`Run ${run.id} is ${run.state}. ${done.length}/${run.steps.length} steps done.`);
  };

  const phase = !run ? -1 : run.state === "Planning" ? 1 : run.state === "Awaiting Approval" ? 6
    : run.state === "Running" ? (run.steps.some((s) => s.attempts > 1) ? 5 : 3) : run.state === "Queued" ? 0 : 7;

  return (
    <main className="mx-auto max-w-7xl px-4 py-10 md:px-8">
      <header className="mb-10 flex flex-wrap items-end justify-between gap-6">
        <div>
          <p className="font-mono text-xs uppercase tracking-[0.3em] text-primary">HackArena · Agentic AI</p>
          <h1 className="mt-3 text-4xl font-bold leading-tight md:text-6xl">
            Autonomous <span className="text-primary">Task Manager</span><span className="blink text-primary">_</span>
          </h1>
          <p className="mt-3 max-w-xl text-muted-foreground">
            Say what you want done. The agent plans it, runs the tools, recovers from failures, and stops to ask you before anything risky.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 font-mono text-xs">
          {[["7", "components"], ["8", "states"], ["6", "tools"], ["≤2", "retries"]].map(([a, b]) => (
            <div key={b} className="rounded-md border bg-card px-4 py-3"><div className="text-2xl text-primary">{a}</div>{b}</div>
          ))}
        </div>
      </header>

      {/* pipeline */}
      <ol className="mb-8 grid grid-cols-4 gap-1 font-mono text-[11px] md:grid-cols-8">
        {PIPE.map((p, i) => (
          <li key={p} className={`rounded border px-2 py-2 text-center transition ${i === phase ? "glow bg-primary text-primary-foreground" : i < phase ? "border-primary/40 text-primary" : "text-muted-foreground"}`}>
            {String(i + 1).padStart(2, "0")} {p}
          </li>
        ))}
      </ol>

      <section className="grid gap-6 lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-6">
          <div className="rounded-xl border bg-card p-5">
            <label className="font-mono text-xs text-muted-foreground">› GOAL</label>
            <textarea value={goal} onChange={(e) => setGoal(e.target.value)} rows={3}
              className="mt-2 w-full resize-none rounded-md border bg-background p-3 font-mono text-sm outline-none focus:border-primary" />
            <div className="mt-2 flex flex-wrap gap-2">
              {EXAMPLES.map((e) => (
                <button key={e} onClick={() => setGoal(e)} className="rounded-full border px-3 py-1 text-xs text-muted-foreground hover:border-primary hover:text-primary">{e.slice(0, 38)}…</button>
              ))}
            </div>
            <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
              <label className="flex cursor-pointer items-center gap-2 text-sm text-muted-foreground">
                <input type="checkbox" checked={inject} onChange={(e) => setInject(e.target.checked)} className="accent-[var(--destructive)]" />
                Simulate a tool failure (tests recovery)
              </label>
              <button onClick={submit} className="glow rounded-md bg-primary px-5 py-2.5 font-semibold text-primary-foreground hover:opacity-90">Run agent →</button>
            </div>
          </div>

          {run && (
            <div className="rounded-xl border bg-card p-5">
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                <div className="font-mono text-sm">{run.id} · <span className={stateTone[run.state]}>{run.state}</span></div>
                {["Running", "Awaiting Approval", "Planning"].includes(run.state) && (
                  <button onClick={cancel} className="rounded border px-3 py-1 text-xs hover:border-destructive hover:text-destructive">Cancel</button>
                )}
              </div>
              <ul className="space-y-2">
                {run.steps.map((s) => (
                  <li key={s.id} className="flex items-center gap-3 rounded-md border bg-background p-3">
                    <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${s.status === "done" ? "bg-success" : s.status === "failed" ? "bg-destructive" : s.status === "skipped" ? "bg-muted-foreground" : "bg-primary/40"}`} />
                    <div className="min-w-0 flex-1">
                      <div className="text-sm font-medium">{s.title} {SENSITIVE.includes(s.tool) && <span className="ml-1 rounded bg-warning/15 px-1.5 py-0.5 font-mono text-[10px] text-warning">NEEDS APPROVAL</span>}</div>
                      <div className="font-mono text-[11px] text-muted-foreground">{s.id} · {s.tool}() · {s.priority}{s.dependsOn.length ? ` · after ${s.dependsOn.join(", ")}` : ""}{s.attempts > 1 ? ` · ${s.attempts} attempts` : ""}</div>
                    </div>
                    <span className="font-mono text-[11px] text-muted-foreground">{s.status}</span>
                  </li>
                ))}
              </ul>

              {run.state === "Awaiting Approval" && (() => {
                const s = nextReady(run.steps); const draft = run.steps.find((x) => x.tool === "draft_email")?.output as { to: string; subject: string; body: string } | undefined;
                return (
                  <div className="mt-4 rounded-lg border border-warning bg-warning/10 p-4">
                    <p className="font-semibold text-warning">⚠ Safety Gate — approve "{s?.title}"?</p>
                    {draft && <pre className="mt-2 whitespace-pre-wrap rounded bg-background p-3 font-mono text-xs">To: {draft.to}{"\n"}Subject: {draft.subject}{"\n\n"}{draft.body}</pre>}
                    <div className="mt-3 flex gap-2">
                      <button onClick={approve} className="rounded-md bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground">Approve & send</button>
                      <button onClick={cancel} className="rounded-md border px-4 py-2 text-sm">Reject</button>
                    </div>
                  </div>
                );
              })()}

              {run.report && <pre className="mt-4 whitespace-pre-wrap rounded-lg border border-success/40 bg-background p-4 font-mono text-xs">{run.report}</pre>}
            </div>
          )}
        </div>

        <div className="space-y-6">
          <div className="rounded-xl border bg-background">
            <div className="flex items-center gap-1.5 border-b px-4 py-2">
              <span className="h-2.5 w-2.5 rounded-full bg-destructive" /><span className="h-2.5 w-2.5 rounded-full bg-warning" /><span className="h-2.5 w-2.5 rounded-full bg-success" />
              <span className="ml-2 font-mono text-xs text-muted-foreground">orchestrator.log</span>
            </div>
            <div className="h-80 overflow-y-auto p-4 font-mono text-xs leading-relaxed">
              {!run && <p className="text-muted-foreground">Waiting for a goal…</p>}
              {run?.log.map((l, i) => (
                <div key={i} className={l.kind === "ok" ? "text-success" : l.kind === "warn" ? "text-warning" : l.kind === "err" ? "text-destructive" : "text-muted-foreground"}>
                  <span className="opacity-50">{new Date(l.t).toLocaleTimeString()}</span> {l.msg}
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-xl border bg-card p-5">
            <p className="font-mono text-xs text-muted-foreground">› ASK THE AGENT'S MEMORY</p>
            <div className="mt-2 flex gap-2">
              <input value={question} onChange={(e) => setQuestion(e.target.value)} onKeyDown={(e) => e.key === "Enter" && ask()} placeholder="What is still pending?"
                className="flex-1 rounded-md border bg-background px-3 py-2 text-sm outline-none focus:border-primary" />
              <button onClick={ask} className="rounded-md bg-accent px-4 text-sm font-semibold text-accent-foreground">Ask</button>
            </div>
            {answer && <p className="mt-3 text-sm">{answer}</p>}
            <label className="mt-4 flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" checked={autoApprove} onChange={(e) => setAutoApprove(e.target.checked)} /> Long-term preference: remember me (saved between visits)
            </label>
          </div>

          {runs.length > 0 && (
            <div className="rounded-xl border bg-card p-5">
              <p className="mb-2 font-mono text-xs text-muted-foreground">› TASK HISTORY</p>
              <ul className="space-y-1">
                {runs.slice(0, 6).map((r) => (
                  <li key={r.id}><button onClick={() => setActiveId(r.id)} className={`w-full truncate rounded px-2 py-1 text-left text-xs hover:bg-muted ${r.id === activeId ? "bg-muted" : ""}`}>
                    <span className="font-mono">{r.id}</span> <span className={stateTone[r.state]}>{r.state}</span> — {r.goal}
                  </button></li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </section>

      <section className="mt-16">
        <h2 className="text-2xl font-bold">Architecture</h2>
        <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[["API Gateway", "Receives instructions"], ["Orchestrator", "Controls the workflow"], ["Planner", "Tasks, priorities, dependencies"], ["Tool Registry", "Selects functions"],
            ["Memory Store", "Run, task & long-term memory"], ["Safety Gate", "Enforces approval"], ["Reporter", "Generates final report"], ["Recovery", "Max 2 retries, then stop"]].map(([a, b], i) => (
            <div key={a} className="rounded-lg border bg-card p-4"><div className="font-mono text-xs text-primary">0{i + 1}</div><div className="mt-1 font-semibold">{a}</div><div className="text-sm text-muted-foreground">{b}</div></div>
          ))}
        </div>
      </section>

      <section className="mt-12 grid gap-6 lg:grid-cols-2">
        <div>
          <h2 className="text-2xl font-bold">REST API</h2>
          <div className="mt-4 overflow-hidden rounded-lg border font-mono text-sm">
            {[["POST", "/task/submit", "Returns unique Task ID"], ["GET", "/task/{id}/status", "Current state & steps"], ["POST", "/task/{id}/approve", "Unblock sensitive action"], ["POST", "/task/{id}/cancel", "Stop the run"], ["GET", "/health", "Liveness check"]].map(([m, p, d]) => (
              <div key={p} className="flex items-center gap-3 border-b bg-card px-4 py-3 last:border-0">
                <span className={`w-12 text-xs font-semibold ${m === "GET" ? "text-accent" : "text-primary"}`}>{m}</span><span className="flex-1">{p}</span><span className="hidden text-xs text-muted-foreground sm:block">{d}</span>
              </div>
            ))}
          </div>
        </div>
        <div>
          <h2 className="text-2xl font-bold">Safety policy</h2>
          <div className="mt-4 grid grid-cols-2 gap-3 text-sm">
            <div className="rounded-lg border border-success/40 bg-card p-4"><p className="font-semibold text-success">Runs freely</p><p className="mt-1 text-muted-foreground">Read · Plan · Agenda · Draft · Report</p></div>
            <div className="rounded-lg border border-warning/50 bg-card p-4"><p className="font-semibold text-warning">Needs your OK</p><p className="mt-1 text-muted-foreground">Send email · Delete records · Purchases</p></div>
          </div>
        </div>
      </section>

      <footer className="mt-16 border-t pt-6 font-mono text-xs text-muted-foreground">Understand → Plan → Validate → Execute → Monitor → Recover → Approve → Report</footer>
    </main>
  );
}

function buildReport(r: Run) {
  const done = r.steps.filter((s) => s.status === "done");
  const fail = r.steps.filter((s) => s.status === "failed");
  const skip = r.steps.filter((s) => s.status === "skipped" || s.status === "pending");
  const top = done.find((s) => s.tool === "prioritise_tasks")?.output as { name: string }[] | undefined;
  return [
    `FINAL REPORT — ${r.id}`, `Goal: ${r.goal}`, "",
    `Completed (${done.length}): ${done.map((s) => s.title).join(", ") || "—"}`,
    fail.length ? `Failed: ${fail.map((s) => `${s.title} (${s.error})`).join(", ")}` : "Failed: none",
    `Not run: ${skip.map((s) => s.title).join(", ") || "none"}`,
    top ? `Top priority: ${top.slice(0, 3).map((t) => t.name).join(" › ")}` : "",
  ].join("\n");
}
