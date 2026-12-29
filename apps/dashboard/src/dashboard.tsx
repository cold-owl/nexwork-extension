import { StrictMode, useEffect, useState } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import {
  isIncomingMessage,
  type ApprovalRecord,
  type DependencyAnalysisReport,
  type DependencyProjectReport,
  type ExecutionProgress,
  type ExecutionRun,
  type EnvironmentInventoryReport,
  type OperationJournalRecord,
  type RepairResolvedRequirement,
  type ScanReport,
  type SetupPlan,
  type SetupPlanAction
} from "./protocol.js";

declare const acquireVsCodeApi: () => {
  postMessage(message:
    | { type: "ready" }
    | { type: "scan" }
    | { type: "cancel-scan" }
    | { type: "exclude-action"; planId: string; actionId: string }
    | { type: "include-action"; planId: string; actionId: string }
    | { type: "run-preflight"; planId: string }
    | { type: "approve-action"; planId: string; actionId: string }
    | { type: "start-execution"; planId: string }
    | { type: "cancel-execution" }
    | { type: "history" }): void;
};

const vscode = acquireVsCodeApi();

function filteredProjectsCountLabel(total: number, query: string, visible: number): string {
  return query.trim() ? `Showing ${visible} of ${total}` : `Showing all ${total}`;
}

function Dashboard(): ReactElement {
  const [report, setReport] = useState<ScanReport | null>(null);
  const [dependencies, setDependencies] = useState<DependencyAnalysisReport | null>(null);
  const [environmentInventory, setEnvironmentInventory] = useState<EnvironmentInventoryReport | null>(null);
  const [plan, setPlan] = useState<SetupPlan | null>(null);
  const [executionRun, setExecutionRun] = useState<ExecutionRun | null>(null);
  const [executionProgress, setExecutionProgress] = useState<ExecutionProgress | null>(null);
  const [history, setHistory] = useState<OperationJournalRecord[]>([]);
  const [historyLoaded, setHistoryLoaded] = useState(false);
  const [approvals, setApprovals] = useState<Record<string, ApprovalRecord>>({});
  const [expandedActions, setExpandedActions] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [projectFilter, setProjectFilter] = useState("");
  const [activeSection, setActiveSection] = useState("workspace-overview");

  useEffect(() => {
    const listener = (event: MessageEvent<unknown>): void => {
      if (!isIncomingMessage(event.data)) {
        setError("Rejected invalid dashboard message.");
        setScanning(false);
        setExecuting(false);
        return;
      }
      const message = event.data;
      if (message.type === "scan-result") {
        setReport(message.report);
        setDependencies(message.dependencies);
        setEnvironmentInventory(message.environmentInventory ?? null);
        setPlan(message.plan);
        setExecutionRun((current) => (current?.planId === message.plan.id ? current : null));
        setApprovals((current) => {
          const next: Record<string, ApprovalRecord> = {};
          for (const [id, record] of Object.entries(current)) {
            if (record.planFingerprint === message.plan.stateFingerprint) {
              next[id] = record;
            }
          }
          return next;
        });
        setError(null);
        setScanning(false);
      } else if (message.type === "scan-error") {
        setError(message.message);
        setScanning(false);
        setExecuting(false);
      } else if (message.type === "plan-updated") {
        setPlan(message.plan);
        if (message.plan.stale) {
          setApprovals({});
        }
      } else if (message.type === "execution-result") {
        setExecutionRun(message.run);
        setExecutionProgress(null);
        setExecuting(false);
      } else if (message.type === "execution-progress") {
        setExecutionProgress(message.progress);
        setExecuting(true);
      } else if (message.type === "history-result") {
        setHistory(message.records);
        setHistoryLoaded(true);
      } else if (message.type === "approval-result") {
        setApprovals((current) => ({
          ...current,
          [message.approval.actionId]: message.approval
        }));
      } else if (message.type === "execution-cancelled") {
        setExecutionProgress(null);
        setExecuting(false);
      }
    };
    window.addEventListener("message", listener);
    vscode.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", listener);
  }, []);


  useEffect(() => {
    if (!report || typeof IntersectionObserver === "undefined") return;
    const sectionIds = ["workspace-overview", "environment-inventory", "detected-projects", "setup-center"];
    const sections = sectionIds
      .map((id) => document.getElementById(id))
      .filter((element): element is HTMLElement => element !== null);
    if (sections.length === 0) return;

    const observer = new IntersectionObserver((entries) => {
      const current = entries
        .filter((entry) => entry.isIntersecting)
        .sort((left, right) =>
          Math.abs(left.boundingClientRect.top - 120) - Math.abs(right.boundingClientRect.top - 120)
        )[0];
      if (current) setActiveSection(current.target.id);
    }, {
      rootMargin: "-12% 0px -68% 0px",
      threshold: [0, 0.1, 0.25]
    });
    sections.forEach((section) => observer.observe(section));
    return () => observer.disconnect();
  }, [report, environmentInventory, plan]);

  const scan = (): void => {
    setScanning(true);
    setError(null);
    vscode.postMessage({ type: "scan" });
  };

  const toggleDetails = (actionId: string): void => {
    setExpandedActions((current) => {
      const next = new Set(current);
      if (next.has(actionId)) {
        next.delete(actionId);
      } else {
        next.add(actionId);
      }
      return next;
    });
  };

  const excludeAction = (actionId: string): void => {
    if (plan) {
      vscode.postMessage({ type: "exclude-action", planId: plan.id, actionId });
    }
  };

  const includeAction = (actionId: string): void => {
    if (plan) {
      vscode.postMessage({ type: "include-action", planId: plan.id, actionId });
    }
  };

  const runPreflight = (): void => {
    if (plan && !plan.stale) {
      setExecuting(true);
      setError(null);
      vscode.postMessage({ type: "run-preflight", planId: plan.id });
    }
  };

  const approveAction = (actionId: string): void => {
    if (plan && !plan.stale) {
      vscode.postMessage({ type: "approve-action", planId: plan.id, actionId });
    }
  };

  const startExecution = (): void => {
    if (plan && !plan.stale) {
      setExecuting(true);
      setError(null);
      vscode.postMessage({ type: "start-execution", planId: plan.id });
    }
  };

  const cancelScan = (): void => {
    vscode.postMessage({ type: "cancel-scan" });
  };

  const cancelExecution = (): void => {
    vscode.postMessage({ type: "cancel-execution" });
  };

  const inspectHistory = (): void => {
    vscode.postMessage({ type: "history" });
  };

  const activeApprovalList = Object.values(approvals);
  const workspaceName = report
    ? report.workspaceRoots.length > 1
      ? `${baseName(report.workspaceRoot)} (+${report.workspaceRoots.length - 1} ${report.workspaceRoots.length - 1 === 1 ? "folder" : "folders"})`
      : baseName(report.workspaceRoot)
    : "";
  const allFrameworks = report
    ? [...new Set([
        ...report.projects.flatMap((project) => project.frameworks),
        ...(dependencies?.projects.flatMap((project) => project.frameworks) ?? [])
      ])].sort()
    : [];
  const primaryPackageManager = report
    ? resolveWorkspacePackageManager(report, dependencies)
    : "unknown";
  const importantWarningCount =
    (report?.warnings.length ?? 0) +
    (dependencies?.warnings.length ?? 0) +
    (plan?.warnings.length ?? 0);
  const dependencyProblemCount = dependencies
    ? dependencies.summary.missing +
      dependencies.summary.mismatches +
      dependencies.summary.conflicts +
      dependencies.summary.invalidRanges
    : 0;
  const activeExecutionRun = executionRun && plan && executionRun.planId === plan.id
    ? executionRun
    : null;
  const overallStatus = computeOverallStatus(
    plan,
    importantWarningCount,
    dependencyProblemCount,
    activeExecutionRun
  );
  const sortedProjects = report
    ? [...report.projects].sort((a, b) => {
        const aIsRoot = a.root.toLowerCase() === report.workspaceRoot.toLowerCase() ? 0 : 1;
        const bIsRoot = b.root.toLowerCase() === report.workspaceRoot.toLowerCase() ? 0 : 1;
        return aIsRoot !== bIsRoot ? aIsRoot - bIsRoot : a.root.localeCompare(b.root);
      })
    : [];
  const normalizedProjectFilter = projectFilter.trim().toLocaleLowerCase();
  const filteredProjects = normalizedProjectFilter
    ? sortedProjects.filter((project) => {
        const dependencyProject = dependencies?.projects.find((item) => item.root === project.root);
        const searchTerms = [
          project.root,
          project.manifests.map((manifest) =>
            [manifest.kind, manifest.path, manifest.name ?? ""].join(" ")
          ).join(" "),
          project.languages.join(" "),
          (project.inferredLanguages ?? []).join(" "),
          project.frameworks.join(" "),
          dependencyProject?.packageManager ?? "",
          dependencyProject?.runtimeRequirement ?? "",
          dependencyProject?.dependencies.map((dependency) => [
            dependency.name,
            dependency.status,
            dependency.types.join(" "),
            dependency.requestedRanges.join(" "),
            dependency.lockfileVersion ?? "",
            dependency.installedVersion ?? "",
            dependency.sourceManifests.join(" ")
          ].join(" ")).join(" ") ?? ""
        ].join(" ").toLocaleLowerCase();
        return searchTerms.includes(normalizedProjectFilter);
      })
    : sortedProjects;
  const metadata = report?.metadata;
  const ecosystemCoverage = environmentInventory
    ? Object.entries(environmentInventory.matches.reduce<Record<string, number>>((counts, match) => {
        counts[match.category] = (counts[match.category] ?? 0) + 1;
        return counts;
      }, {})).sort(([a], [b]) => a.localeCompare(b))
    : [];

  return (
    <main aria-label="Nexwork DevSetup dashboard">
      <header>
        <div>
          <p className="eyebrow">NEXWORK DEVSETUP</p>
          <h1>Development environment control center</h1>
          <p className="tagline">One click from project to production.</p>
        </div>
        {scanning ? (
          <button type="button" className="secondary-button" onClick={cancelScan}>
            Cancel scan
          </button>
        ) : (
          <button type="button" onClick={scan}>
            Scan workspace
          </button>
        )}
      </header>

      {report && (
        <nav className="dashboard-nav" aria-label="Dashboard sections">
          <a href="#workspace-overview" aria-current={activeSection === "workspace-overview" ? "location" : undefined} onClick={() => setActiveSection("workspace-overview")}>Overview</a>
          {environmentInventory && (
            <a href="#environment-inventory" aria-current={activeSection === "environment-inventory" ? "location" : undefined} onClick={() => setActiveSection("environment-inventory")}>Environment</a>
          )}
          <a href="#detected-projects" aria-current={activeSection === "detected-projects" ? "location" : undefined} onClick={() => setActiveSection("detected-projects")}>Projects</a>
          {plan && (
            <a href="#setup-center" aria-current={activeSection === "setup-center" ? "location" : undefined} onClick={() => setActiveSection("setup-center")}>Setup center</a>
          )}
        </nav>
      )}

      {error && (
        <section className="panel error error-banner" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="secondary-button"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
          >
            Dismiss
          </button>
        </section>
      )}
      {!report && !error && (
        <section className="empty" aria-label="Empty workspace state">
          <h2>Workspace not scanned</h2>
          <p>Run a read-only scan to detect languages, manifests, frameworks, and project roots without executing project code or modifying files.</p>
          <ol className="onboarding-steps">
            <li><strong>Detect:</strong> Scan manifests, lockfiles, and local environments (read-only).</li>
            <li><strong>Plan:</strong> Review proposed actions, risks, and recovery limitations.</li>
            <li><strong>Approve &amp; run:</strong> Explicitly approve file changes, installs, or host commands.</li>
            <li><strong>Verify:</strong> Check actual command completion, verification status, and history.</li>
          </ol>
          {scanning ? (
            <button type="button" className="secondary-button" onClick={cancelScan}>
              Cancel scan
            </button>
          ) : (
            <button type="button" onClick={scan}>
              Scan workspace
            </button>
          )}
        </section>
      )}
      {!report && historyLoaded && history.length > 0 && (
        <section className="panel history-list" aria-label="Persisted operation history">
          <h2>Operation history (from previous sessions)</h2>
          {history.map((record) => (
            <article key={record.operationId}>
              <div className="operation-heading">
                <strong>{record.actionId}</strong>
                <span className={`badge badge-${record.status}`}>{formatJournalStatus(record)}</span>
                <small>{new Date(record.startedAt).toLocaleString()}</small>
              </div>
              {record.error && <p className="stale-warning">{record.error}</p>}
            </article>
          ))}
        </section>
      )}
      {report && (
        <>
          <section className="panel workspace-overview" id="workspace-overview" aria-label="Workspace overview">
            <div className="workspace-overview-heading">
              <div>
                <p className="eyebrow">WORKSPACE</p>
                <h2>{workspaceName}</h2>
              </div>
              <span className={`badge badge-status-${overallStatus.tone}`}>{overallStatus.label}</span>
            </div>
            <div className="stats" aria-label="Scan summary">
              <article>
                <span>Projects</span>
                <strong>{report.projects.length}</strong>
              </article>
              <article>
                <span>Package manager</span>
                <strong className="stat-text">{primaryPackageManager}</strong>
              </article>
              <article>
                <span>Languages</span>
                <div className="chips compact-chips">
                  {report.languages.map((language) => (
                    <span key={language} title="Confirmed by scanned source files">{language}</span>
                  ))}
                  {(report.inferredLanguages ?? []).map((language) => (
                    <span
                      key={`inferred-${language}`}
                      className="chip-inferred"
                      title="Inferred from project manifests; no matching source files were detected yet"
                    >
                      {language} (manifest)
                    </span>
                  ))}
                  {report.languages.length === 0 && (report.inferredLanguages?.length ?? 0) === 0 && (
                    <span className="muted">None detected</span>
                  )}
                </div>
              </article>
              <article>
                <span>Frameworks</span>
                <div className="chips compact-chips">
                  {allFrameworks.length > 0
                    ? allFrameworks.map((framework) => <span key={framework}>{framework}</span>)
                    : <span className="muted">None detected</span>}
                </div>
              </article>
            </div>

            {(importantWarningCount > 0 || dependencyProblemCount > 0) && (
              <div className="analysis-warnings" role="region" aria-label="Important warnings and problems">
                <h3>Important warnings and problems</h3>
                {dependencyProblemCount > 0 && dependencies && (
                  <p>
                    Dependencies: {dependencies.summary.missing} missing, {dependencies.summary.mismatches} mismatched,{" "}
                    {dependencies.summary.conflicts} conflicting, {dependencies.summary.invalidRanges} invalid ranges.
                  </p>
                )}
                {report.warnings.map((warning) => (
                  <p key={`scan-${warning.path}-${warning.message}`}>
                    <strong>Scan:</strong> {baseName(warning.path)} — {warning.message}
                  </p>
                ))}
                {dependencies?.warnings.map((warning) => (
                  <p key={`dep-${warning.path}-${warning.message}`}>
                    <strong>Dependency:</strong> {baseName(warning.path)} — {warning.message}
                  </p>
                ))}
                {plan?.warnings.map((warning) => (
                  <p key={`plan-${warning.kind}-${warning.message}`}>
                    <strong>Plan:</strong> {warning.message}
                  </p>
                ))}
              </div>
            )}
          </section>


          {environmentInventory && (
            <section className="panel" id="environment-inventory" aria-label="Environment knowledge library">
              <div className="section-heading">
                <div>
                  <p className="eyebrow">DETERMINISTIC ENVIRONMENT LIBRARY</p>
                  <h2>Environment inventory</h2>
                </div>
                <span className="muted-summary">
                  {environmentInventory.matches.length} catalogue entries matched
                </span>
              </div>
              <div className="stats" aria-label="Environment inventory summary">
                <article><span>Observed names</span><strong>{environmentInventory.summary.observedNames}</strong></article>
                <article><span>Recognised observations</span><strong>{environmentInventory.summary.recognizedObservations}</strong></article>
                <article><span>Unrecognised</span><strong>{environmentInventory.summary.unrecognizedObservations}</strong></article>
                <article><span>Ambiguous</span><strong>{environmentInventory.summary.ambiguousObservations}</strong></article>
              </div>
              {ecosystemCoverage.length > 0 && (
                <div className="coverage-strip" aria-label="Matched ecosystem areas">
                  <span className="muted-summary">Matched areas</span>
                  <div className="chips compact-chips">
                    {ecosystemCoverage.map(([category, count]) => (
                      <span key={category}>{category} · {count}</span>
                    ))}
                  </div>
                </div>
              )}
              {environmentInventory.probes.length > 0 && (
                <details>
                  <summary>Read-only tool checks ({environmentInventory.probes.length})</summary>
                  <div className="project-cards">
                    {environmentInventory.probes.map((probe) => (
                      <article className="project-card" key={`${probe.entryId}-${probe.probeId}`}>
                        <div className="workspace-overview-heading">
                          <strong>{probe.entryName}</strong>
                          <span className={`badge badge-status-${probe.status === "available" ? "ready" : probe.status === "incompatible" ? "warning" : "unknown"}`}>
                            {probe.status}
                          </span>
                        </div>
                        <p className="muted-summary">
                          {probe.probeId}{probe.version ? ` · version ${probe.version}` : ""}
                        </p>
                        {probe.resolvedExecutable && <code>{probe.resolvedExecutable}</code>}
                        {probe.error && <p className="muted-summary">{probe.error}</p>}
                      </article>
                    ))}
                  </div>
                </details>
              )}
              {environmentInventory.truncated && (
                <p className="stale-warning" role="status">
                  The inventory reached a scan limit. Some PATH or workspace entries may not have been inspected.
                </p>
              )}
              <div className="project-cards">
                {environmentInventory.matches.map((match) => (
                  <article className="project-card" key={match.entryId}>
                    <div className="workspace-overview-heading">
                      <h3>{match.name}</h3>
                      <span className="badge">{match.category}</span>
                    </div>
                    <p className="muted-summary">
                      {match.lifecycle} · {match.observations.length} evidence {match.observations.length === 1 ? "item" : "items"}
                    </p>
                    {match.guide && (
                      <details>
                        <summary>{match.guide.title}</summary>
                        <p>{match.guide.summary}</p>
                        <p className="muted-summary">{match.guide.platformNote}</p>
                        <ol>
                          {match.guide.steps.map((item) => (
                            <li key={item.step.id}>
                              {item.step.kind === "manual"
                                ? item.step.instruction
                                : item.step.description}
                              {item.step.kind === "probe" && (
                                <span className="muted-summary">
                                  {item.executableProbeAvailable ? " · registered read-only probe" : " · probe not yet supported"}
                                </span>
                              )}
                            </li>
                          ))}
                        </ol>
                      </details>
                    )}
                    <div className="chips">
                      {match.observations.slice(0, 8).map((observation, index) => (
                        <span key={`${match.entryId}-${observation.source}-${observation.name}-${index}`}
                          title={observation.location ?? observation.source}>
                          {observation.name} · {observation.source}
                        </span>
                      ))}
                      {match.observations.length > 8 && (
                        <span>+{match.observations.length - 8} more</span>
                      )}
                    </div>
                  </article>
                ))}
                {environmentInventory.matches.length === 0 && (
                  <p className="muted">No environment library entries matched the current evidence.</p>
                )}
              </div>
              <details>
                <summary>All observed names ({environmentInventory.observations.length})</summary>
                <div className="chips">
                  {environmentInventory.observations.map((observation, index) => (
                    <span key={`observed-${observation.source}-${observation.name}-${index}`}
                      title={observation.location ?? observation.source}>
                      {observation.name} · {observation.source}
                    </span>
                  ))}
                </div>
              </details>
              <details>
                <summary>Unrecognised names ({environmentInventory.unmatched.length})</summary>
                <div className="chips">
                  {environmentInventory.unmatched.map((observation, index) => (
                    <span key={`unknown-${observation.source}-${observation.name}-${index}`}
                      title={observation.location ?? observation.source}>
                      {observation.name} · {observation.source}
                    </span>
                  ))}
                </div>
              </details>
              {environmentInventory.ambiguous.length > 0 && (
                <details>
                  <summary>Ambiguous catalogue matches ({environmentInventory.ambiguous.length})</summary>
                  {environmentInventory.ambiguous.slice(0, 200).map((item, index) => (
                    <p key={`ambiguous-${item.observation.name}-${index}`}>
                      <strong>{item.observation.name}</strong>: {item.candidateEntryIds.join(", ")}
                    </p>
                  ))}
                </details>
              )}
              <p className="muted-summary">
                Discovery reads executable names and environment-variable names only. It never records environment-variable values or runs unknown executables. Catalogue-only entries provide guidance; OS-wide installation is not yet supported.
              </p>
            </section>
          )}

          <section className="panel" id="detected-projects" aria-label="Detected projects">
            <div className="section-heading">
              <div>
                <h2>Projects ({report.projects.length})</h2>
                {dependencies && (
                  <span className="muted-summary">
                    {dependencies.summary.total} {dependencies.summary.total === 1 ? "dependency" : "dependencies"} ·{" "}
                    {dependencyProblemCount} {dependencyProblemCount === 1 ? "problem" : "problems"}
                  </span>
                )}
              </div>
              <span className="muted-summary" aria-live="polite">
                {filteredProjectsCountLabel(sortedProjects.length, projectFilter, filteredProjects.length)}
              </span>
            </div>
            {report.projects.length === 0 ? (
              <p>No project manifests or source files were found.</p>
            ) : (
              <>
                <label className="project-filter">
                  <span>Filter projects and dependencies</span>
                  <input
                    type="search"
                    value={projectFilter}
                    onChange={(event) => setProjectFilter(event.currentTarget.value)}
                    placeholder="Project, package, manifest, framework, version or status…"
                    aria-label="Filter projects and dependencies"
                  />
                  {projectFilter && (
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => setProjectFilter("")}
                    >
                      Clear
                    </button>
                  )}
                </label>
                {filteredProjects.length === 0 ? (
                  <div className="empty filter-empty" role="status">
                    <h3>No matching projects</h3>
                    <p>Try a project path, manifest type, package name, version or status such as “missing”.</p>
                  </div>
                ) : (
                  <div className="project-cards">
                    {filteredProjects.map((project) => {
                      const depProject = dependencies?.projects.find((item) => item.root === project.root);
                      return (
                        <ProjectCard
                          key={project.root}
                          workspaceRoot={report.workspaceRoot}
                          project={project}
                          dependencyProject={depProject}
                        />
                      );
                    })}
                  </div>
                )}
              </>
            )}
          </section>

          {plan && (
            <section className="panel setup-center" id="setup-center">
              <div className="setup-heading">
                <div>
                  <p className="eyebrow">SETUP CENTER</p>
                  <h2>Proposed setup plan</h2>
                </div>
                <button type="button" onClick={scan} disabled={scanning}>
                  {scanning ? "Regenerating…" : "Regenerate plan"}
                </button>
              </div>
              <div className="plan-summary" aria-label="Setup plan summary">
                <article><span>Confirmed problems</span><strong>{plan.summary.confirmedProblems}</strong></article>
                <article>
                  <span>Recommended validations</span>
                  <strong>{plan.actions.filter((a) => !a.excluded && isRecommendedValidation(a)).length}</strong>
                </article>
                <article><span>Informational checks</span><strong>{plan.summary.unknownStates}</strong></article>
                <article><span>Required approvals</span><strong>{plan.summary.requiredApprovals}</strong></article>
              </div>
              {plan.stale && (
                <p className="stale-warning" role="alert">
                  This plan is stale. Regenerate it before relying on its recommendations.
                </p>
              )}
              {plan.repair && (
                <RepairRequirementsPanel
                  workspaceRoot={report.workspaceRoot}
                  repair={plan.repair}
                />
              )}
              <div className="execution-controls" role="group" aria-label="Execution controls">
                <button
                  type="button"
                  onClick={runPreflight}
                  disabled={executing || scanning || plan.stale}
                >
                  Run read-only preflight
                </button>
                <button
                  type="button"
                  onClick={startExecution}
                  disabled={executing || scanning || plan.stale}
                >
                  Start approved execution
                </button>
                <button
                  type="button"
                  onClick={cancelExecution}
                  disabled={!executing}
                >
                  Cancel execution
                </button>
                <button type="button" onClick={inspectHistory}>
                  Refresh history
                </button>
              </div>
              {activeApprovalList.length > 0 && (
                <div className="approval-state" role="status" aria-live="polite">
                  {activeApprovalList.map((record) => (
                    <p key={record.approvalId}>
                      Approval bound to action <code>{record.actionId}</code> (scope: {record.scope}), expires{" "}
                      {new Date(record.expiresAt).toLocaleString()}.
                    </p>
                  ))}
                </div>
              )}
              {executionProgress && (
                <div
                  className="execution-progress"
                  aria-label="Execution progress"
                  aria-live="polite"
                  role="status"
                >
                  <span>{executionProgress.status}</span>
                  <progress
                    value={executionProgress.completed}
                    max={Math.max(executionProgress.total, 1)}
                    aria-label="Completed actions"
                  />
                  <strong>{executionProgress.completed} / {executionProgress.total}</strong>
                  {executionProgress.currentActionId && (
                    <small>Current action: {executionProgress.currentActionId}</small>
                  )}
                </div>
              )}
              {executionRun && (
                <div className="execution-status">
                  <h3>Execution status</h3>
                  <p>
                    <strong>{executionRun.status}</strong>
                    {executionRun.cancelled && " — cancellation requested"}
                  </p>
                  {executionRun.error && <p className="stale-warning">{executionRun.error}</p>}
                  <div className="operation-list">
                    {executionRun.operations.map((operation) => {
                      const actionTitle = plan.actions.find((a) => a.id === operation.actionId)?.title ?? operation.actionId;
                      const blockedByPolicy = operation.probeStatus === "blocked-by-policy";
                      return (
                        <article key={operation.operationId}>
                          <div className="operation-heading">
                            <strong>{actionTitle}</strong>
                            <span className={`badge badge-${blockedByPolicy ? "blocked" : operation.status}`}>
                              {blockedByPolicy ? "Blocked by policy" : operation.status}
                            </span>
                            {operation.probeStatus && !blockedByPolicy && <span>{operation.probeStatus}</span>}
                          </div>
                          {operation.verificationDetails && <p>{operation.verificationDetails}</p>}
                          {operation.error && <p className="stale-warning">{operation.error}</p>}
                          {operation.stdout && <pre>{operation.stdout}</pre>}
                          {operation.stderr && <pre>{operation.stderr}</pre>}
                        </article>
                      );
                    })}
                  </div>
                </div>
              )}
              {historyLoaded && (
                <div className="history-list" role="region" aria-label="Operation history">
                  <h3>Operation history</h3>
                  {history.length === 0 ? (
                    <p>No operations have been recorded yet.</p>
                  ) : (
                    history.map((record) => (
                      <article key={record.operationId}>
                        <div className="operation-heading">
                          <strong>{record.actionId}</strong>
                          <span className={`badge badge-${record.status}`}>{formatJournalStatus(record)}</span>
                          <small>{new Date(record.startedAt).toLocaleString()}</small>
                        </div>
                        {record.exitCode !== undefined && <p>Exit code: {record.exitCode}</p>}
                        {record.error && <p className="stale-warning">{record.error}</p>}
                        {record.stdout && <pre>{record.stdout}</pre>}
                        {record.stderr && <pre>{record.stderr}</pre>}
                      </article>
                    ))
                  )}
                </div>
              )}
              <div className="action-list">
                {plan.actions.map((action) => (
                  <SetupAction
                    key={action.id}
                    workspaceRoot={report.workspaceRoot}
                    action={action}
                    lifecycleState={
                      activeExecutionRun?.actionStates?.[action.id] ??
                      plan.repair?.actionStates?.[action.id]
                    }
                    expanded={expandedActions.has(action.id)}
                    approved={Boolean(approvals[action.id])}
                    stale={plan.stale}
                    disabled={executing || scanning}
                    onToggle={() => toggleDetails(action.id)}
                    onExclude={() => excludeAction(action.id)}
                    onInclude={() => includeAction(action.id)}
                    onApprove={() => approveAction(action.id)}
                  />
                ))}
              </div>
            </section>
          )}

          <details className="panel technical-details">
            <summary>Technical Details</summary>
            <div className="technical-details-body">
              <dl>
                <dt>Workspace root</dt><dd><code>{report.workspaceRoot}</code></dd>
                <dt>Files / directories scanned</dt><dd>{report.filesScanned} files · {report.directoriesScanned} directories</dd>
                <dt>Truncated</dt><dd>{report.truncated ? "Yes" : "No"}</dd>
                <dt>Workspace fingerprint</dt><dd><code>{report.workspaceStateFingerprint}</code></dd>
              </dl>
              {metadata && (
                <>
                  {metadata.typescriptConfigs.length > 0 && (
                    <div>
                      <h3>TypeScript configurations</h3>
                      <ul>
                        {metadata.typescriptConfigs.map((item) => (
                          <li key={item}><code>{relativeLabel(report.workspaceRoot, item)}</code></li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {metadata.ciWorkflows.length > 0 && (
                    <div>
                      <h3>CI workflows</h3>
                      <ul>
                        {metadata.ciWorkflows.map((item) => (
                          <li key={item}><code>{relativeLabel(report.workspaceRoot, item)}</code></li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {metadata.documentationDirs.length > 0 && (
                    <div>
                      <h3>Documentation directories</h3>
                      <ul>
                        {metadata.documentationDirs.map((item) => (
                          <li key={item}><code>{relativeLabel(report.workspaceRoot, item)}</code></li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
              <div>
                <h3>Detected manifests</h3>
                {report.projects.map((project) => (
                  <div key={project.root} className="technical-project">
                    <strong>{relativeLabel(report.workspaceRoot, project.root)}</strong>
                    <ul>
                      {project.manifests.map((manifest) => (
                        <li key={manifest.path}>
                          <code>{manifest.kind}</code>: <code>{relativeLabel(report.workspaceRoot, manifest.path)}</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
              {plan && (
                <div>
                  <h3>Execution order</h3>
                  <ol>
                    {plan.executionOrder.map((actionId) => {
                      const action = plan.actions.find((item) => item.id === actionId);
                      return <li key={actionId}>{action?.title ?? actionId}</li>;
                    })}
                  </ol>
                </div>
              )}
            </div>
          </details>
          <p className="timestamp">Scanned {new Date(report.scannedAt).toLocaleString()}</p>
        </>
      )}
    </main>
  );
}

function ProjectCard(props: {
  workspaceRoot: string;
  project: ScanReport["projects"][number];
  dependencyProject: DependencyProjectReport | undefined;
}): ReactElement {
  const { workspaceRoot, project, dependencyProject } = props;
  const label = relativeLabel(workspaceRoot, project.root);
  const pkgName = project.manifests.find((manifest) => manifest.kind === "package-json")?.name;
  const issueCount = dependencyProject
    ? dependencyProject.dependencies.filter((dep) =>
        dep.status === "missing" || dep.status === "mismatch" || dep.conflict || dep.invalidRange
      ).length
    : 0;
  return (
    <details className="project-card">
      <summary>
        <div className="project-card-title">
          <strong>{label}</strong>
          {pkgName && <span className="muted-summary">{pkgName}</span>}
        </div>
        <div className="project-card-meta">
          {project.languages.map((language) => (
            <span className="mini-chip" key={language} title="Confirmed by scanned source files">{language}</span>
          ))}
          {(project.inferredLanguages ?? []).map((language) => (
            <span
              className="mini-chip chip-inferred"
              key={`inferred-${language}`}
              title="Inferred from project manifests; no matching source files were detected yet"
            >
              {language} (manifest)
            </span>
          ))}
          {project.frameworks.map((framework) => <span className="mini-chip" key={framework}>{framework}</span>)}
          {dependencyProject && <span className="mini-chip">{dependencyProject.packageManager}</span>}
          {dependencyProject && (
            <span className={`mini-chip ${issueCount > 0 ? "chip-issue" : "chip-ok"}`}>
              {issueCount > 0
                ? `${issueCount} ${issueCount === 1 ? "issue" : "issues"}`
                : `${dependencyProject.dependencies.length} ${dependencyProject.dependencies.length === 1 ? "dep" : "deps"} ok`}
            </span>
          )}
        </div>
      </summary>
      <div className="project-card-body">
        <p>Path: <code>{project.root}</code></p>
        {project.languages.length === 0 && (project.inferredLanguages?.length ?? 0) > 0 && (
          <p className="muted-summary">
            Languages inferred from manifests ({(project.inferredLanguages ?? []).join(", ")}); no matching source files have been detected yet.
          </p>
        )}
        {dependencyProject?.runtimeRequirement && (
          <p>Runtime requirement: <code>{dependencyProject.runtimeRequirement}</code></p>
        )}
        {dependencyProject && dependencyProject.scripts.length > 0 && (
          <p>Scripts: {dependencyProject.scripts.join(", ")}</p>
        )}
        {dependencyProject && dependencyProject.dependencies.length > 0 && (
          <div className="table-scroll">
            <div className="dependency-table" role="table" aria-label={`Dependencies for ${label}`}>
              <div className="dependency-row dependency-header" role="row">
                <span role="columnheader">Dependency</span>
                <span role="columnheader">Type</span>
                <span role="columnheader">Requested</span>
                <span role="columnheader">Installed / lock</span>
                <span role="columnheader">Status</span>
              </div>
              {dependencyProject.dependencies.map((dependency) => (
                <div className="dependency-row compact-dependency-row" role="row" key={dependency.name}>
                  <strong role="cell">{dependency.name}</strong>
                  <span role="cell">{dependency.types.join(", ")}</span>
                  <code role="cell">{dependency.requestedRanges.join(", ")}</code>
                  <span role="cell">
                    {dependency.installedVersion ?? "—"} / {dependency.workspace ? "workspace" : (dependency.lockfileVersion ?? "—")}
                  </span>
                  <span role="cell" className={`status-${dependency.status}`}>
                    {dependency.status}
                    {dependency.conflict && " / conflict"}
                    {dependency.invalidRange && " / invalid range"}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </details>
  );
}

function RepairRequirementsPanel(props: {
  workspaceRoot: string;
  repair: NonNullable<SetupPlan["repair"]>;
}): ReactElement {
  const { workspaceRoot, repair } = props;
  const maxShownGraphNodes = 25;
  const graphOrder = repair.dependencyGraph.executionOrder;
  const graphPreview = graphOrder.slice(0, maxShownGraphNodes);
  return (
    <div className="repair-panel" role="region" aria-label="Environment requirements and repair graph">
      <div className="section-heading">
        <h3>Environment requirements ({repair.summary.totalRequirements})</h3>
        <span className="muted-summary">
          {repair.platform} · {repair.architecture} · graph {repair.dependencyGraph.valid ? "valid" : "has conflicts"}
        </span>
      </div>
      <div className="repair-summary">
        <span>Satisfied: <strong>{repair.summary.satisfied}</strong></span>
        <span>Missing: <strong>{repair.summary.missing}</strong></span>
        <span>Incompatible: <strong>{repair.summary.incompatible}</strong></span>
        <span>Policy blocked: <strong>{repair.summary.blockedByPolicy}</strong></span>
        <span>Manual: <strong>{repair.summary.manual}</strong></span>
        <span>Unsupported: <strong>{repair.summary.unsupported}</strong></span>
        <span>Conflicts: <strong>{repair.summary.conflicts}</strong></span>
      </div>
      {repair.conflicts.length > 0 && (
        <div className="analysis-warnings" role="region" aria-label="Repair conflicts">
          {repair.conflicts.map((conflict, index) => (
            <p key={`${conflict.entryId}-${conflict.kind}-${index}`}>
              <strong>{conflict.entryId} ({conflict.kind}):</strong> {conflict.message}
            </p>
          ))}
        </div>
      )}
      {repair.requirements.length === 0 ? (
        <p className="muted-summary">No explicit environment requirements extracted for this workspace.</p>
      ) : (
        <div className="project-cards">
          {repair.requirements.map((req) => (
            <RepairRequirementRow
              key={req.id}
              workspaceRoot={workspaceRoot}
              requirement={req}
            />
          ))}
        </div>
      )}
      {graphOrder.length > 0 && (
        <details className="repair-graph-details">
          <summary>
            Dependency graph ({repair.dependencyGraph.nodes.length} nodes, {repair.dependencyGraph.edges.length} edges)
          </summary>
          <p className="muted-summary">
            Execution order: {graphPreview.join(" → ")}
            {graphOrder.length > maxShownGraphNodes ? ` … (+${graphOrder.length - maxShownGraphNodes} more)` : ""}
          </p>
        </details>
      )}
    </div>
  );
}

function RepairRequirementRow(props: {
  workspaceRoot: string;
  requirement: RepairResolvedRequirement;
}): ReactElement {
  const { workspaceRoot, requirement } = props;
  const tone = requirement.status === "satisfied"
    ? "ready"
    : requirement.status === "missing" || requirement.status === "incompatible" || requirement.status === "conflict"
      ? "issue"
      : requirement.status === "blocked-by-policy"
        ? "blocked"
        : "unknown";
  return (
    <details className="project-card">
      <summary>
        <div className="project-card-title">
          <strong>{requirement.displayName}</strong>
          <span className="muted-summary">{requirement.entryId}</span>
        </div>
        <div className="project-card-meta">
          <span className={`mini-chip repair-status-${tone}`}>
            {requirement.status.replace(/-/gu, " ")}
          </span>
          {requirement.optional && <span className="mini-chip">optional</span>}
          {requirement.mergedConstraint && (
            <span className="mini-chip">req: {requirement.mergedConstraint}</span>
          )}
          {requirement.resolvedProvider?.version && (
            <span className="mini-chip chip-ok">exact pin: {requirement.resolvedProvider.version}</span>
          )}
          {requirement.installedVersion && (
            <span className="mini-chip">found: {requirement.installedVersion}</span>
          )}
          {requirement.resolvedProvider && (
            <span className="mini-chip">
              {requirement.resolvedProvider.manager} · {requirement.resolvedProvider.scope}
            </span>
          )}
        </div>
      </summary>
      <div className="project-card-body">
        <p>{requirement.reason}</p>
        {requirement.resolvedExecutable && (
          <p>Executable: <code>{requirement.resolvedExecutable}</code></p>
        )}
        {requirement.versionConstraints.length > 0 && (
          <div className="version-constraints">
            <strong>Declared version constraints</strong>
            <ul>
              {requirement.versionConstraints.map((constraint, index) => (
                <li key={`${constraint}-${index}`}><code>{constraint}</code></li>
              ))}
            </ul>
          </div>
        )}
        {requirement.resolvedProvider && (
          <div className="provider-capability">
            <p>
              Provider: <code>{requirement.resolvedProvider.manager}</code> · Package:{" "}
              <code>{requirement.resolvedProvider.packageId}</code> · Scope: {requirement.resolvedProvider.scope}
              {requirement.resolvedProvider.requiresElevation ? " (requires already-elevated host)" : ""}
            </p>
            <p className="muted-summary">
              Exact-version pinning: {requirement.resolvedProvider.version
                ? `guaranteed by this adapter at ${requirement.resolvedProvider.version}`
                : requirement.resolvedProvider.supportsVersionPin
                  ? "adapter supports exact pins, but the declared requirement cannot be translated into a safe exact version"
                  : "not supported by this adapter; Nexwork will not substitute an unpinned latest release"}
            </p>
          </div>
        )}
        {requirement.alternatives.length > 0 && (
          <p>Alternatives: {requirement.alternatives.join(", ")}</p>
        )}
        {requirement.dependsOn.length > 0 && (
          <p>Depends on: {requirement.dependsOn.join(", ")}</p>
        )}
        {requirement.evidenceCaveat && (
          <p className="muted-summary"><strong>Evidence caveat:</strong> {requirement.evidenceCaveat}</p>
        )}
        {requirement.provenance.length > 0 && (
          <ul className="provenance-list">
            {requirement.provenance.map((prov, index) => (
              <li key={`${prov.source}-${prov.location}-${index}`}>
                <strong>{prov.source}</strong> ({relativeLabel(workspaceRoot, prov.location)}): {prov.detail}
                {prov.versionConstraint && <> · Version: <code>{prov.versionConstraint}</code></>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </details>
  );
}

function SetupAction(props: {
  workspaceRoot: string;
  action: SetupPlanAction;
  lifecycleState: string | undefined;
  expanded: boolean;
  approved: boolean;
  stale: boolean;
  disabled: boolean;
  onToggle(): void;
  onExclude(): void;
  onInclude(): void;
  onApprove(): void;
}): ReactElement {
  const {
    workspaceRoot,
    action,
    lifecycleState,
    expanded,
    approved,
    stale,
    disabled,
    onToggle,
    onExclude,
    onInclude,
    onApprove
  } = props;
  const category = actionCategory(action);
  const executesHostCode =
    action.operation.kind === "script-run" ||
    action.operation.kind === "cmake-configure" ||
    action.operation.kind === "build-validation" ||
    action.operation.kind === "python-validation" ||
    action.operation.kind === "environment-provision";
  return (
    <article className={`setup-action ${action.excluded ? "excluded" : ""}`} aria-label={action.title}>
      <div className="setup-action-heading">
        <div>
          <h3>{action.title} <small className="action-target">({relativeLabel(workspaceRoot, action.targetProject)})</small></h3>
          <p>{action.explanation}</p>
          {action.operation.kind === "environment-provision" && action.operation.packageId && (
            <p className="muted-summary">
              Provider: <code>{action.operation.manager}</code> · Package: <code>{action.operation.packageId}</code> · Scope:{" "}
              {action.operation.requiresElevation ? "machine (requires already-elevated host)" : "user"}
              {action.operation.version ? ` · Exact version: ${action.operation.version}` : ""}
            </p>
          )}
          {(action.risk === "high" || action.risk === "critical" || executesHostCode) && (
            <p className="inline-disclosure">
              {action.securityDisclosure}
            </p>
          )}
        </div>
        <div className="action-tags">
          {lifecycleState && (
            <span className={`state-neutral state-${knownLifecycleState(lifecycleState)}`}>
              {lifecycleState.replace(/_/gu, " ")}
            </span>
          )}
          <span className={`category-${category.tone}`}>{category.label}</span>
          <span className={`risk-${action.risk}`}>{action.risk}</span>
          <span>{action.approval}</span>
        </div>
      </div>
      <div className="action-controls">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-controls={`action-details-${action.id}`}
          aria-label={`${expanded ? "Hide" : "Show"} details for ${action.title}`}
        >
          {expanded ? "Hide details" : "Show details"}
        </button>
        {action.excludable && action.optional && !action.excluded && (
          <button
            type="button"
            onClick={onExclude}
            disabled={disabled}
            aria-label={`Exclude ${action.title}`}
          >
            Exclude recommendation
          </button>
        )}
        {action.excludable && action.optional && action.excluded && (
          <button
            type="button"
            onClick={onInclude}
            disabled={disabled}
            aria-label={`Include ${action.title}`}
          >
            Include recommendation
          </button>
        )}
        {(action.approval === "required" || action.approval === "explicit") &&
          !action.excluded && (
          <button
            type="button"
            onClick={onApprove}
            disabled={approved || stale || disabled}
            aria-label={approved ? `${action.title} approved` : `Approve ${action.title}`}
          >
            {approved ? "Approved" : "Approve action"}
          </button>
        )}
      </div>
      {expanded && (
        <div className="action-details" id={`action-details-${action.id}`}>
          <dl>
            <dt>Target</dt><dd>{action.targetProject}</dd>
            <dt>Ecosystem</dt><dd>{action.ecosystem}</dd>
            <dt>Expected outcome</dt><dd>{action.expectedOutcome}</dd>
            <dt>Security disclosure</dt><dd>{action.securityDisclosure}</dd>
            <dt>Prerequisites</dt><dd>{action.prerequisites.join(", ") || "None"}</dd>
            <dt>Affected files</dt><dd>{action.affectedFiles.join(", ") || "None"}</dd>
            <dt>Reversibility</dt><dd>{action.reversibility}</dd>
            <dt>Rollback</dt><dd>{action.rollbackStrategy}</dd>
            <dt>Operation</dt><dd><pre>{formatOperation(action.operation)}</pre></dd>
          </dl>
          <h4>Diagnostic evidence</h4>
          <ul>
            {action.diagnostic.evidence.map((evidence) => <li key={evidence}>{evidence}</li>)}
          </ul>
          {action.blockedReason && <p className="stale-warning">{action.blockedReason}</p>}
        </div>
      )}
    </article>
  );
}

function isRecommendedValidation(action: SetupPlanAction): boolean {
  return action.type.startsWith("validate-") && action.diagnostic.status !== "confirmed";
}

function actionCategory(action: SetupPlanAction): { label: string; tone: string } {
  if (action.diagnostic.status === "confirmed") {
    return { label: "Confirmed problem", tone: "problem" };
  }
  if (isRecommendedValidation(action)) {
    return { label: "Recommended validation", tone: "validation" };
  }
  if (action.diagnostic.status === "probable") {
    return { label: "Probable problem", tone: "warning" };
  }
  return { label: "Informational check", tone: "info" };
}

function formatJournalStatus(record: OperationJournalRecord): string {
  return record.probeStatus === "blocked-by-policy" ? "Blocked by policy" : record.status;
}

function resolveWorkspacePackageManager(
  report: ScanReport,
  dependencies: DependencyAnalysisReport | null
): string {
  const rootDep = dependencies?.projects.find((project) => project.root === report.workspaceRoot);
  if (rootDep && rootDep.packageManager !== "unknown") {
    return rootDep.packageManager;
  }
  const managers = [...new Set([
    ...report.projects.flatMap((project) => project.packageManagers),
    ...(dependencies?.projects.map((project) => project.packageManager).filter((m) => m !== "unknown") ?? [])
  ])];
  return managers.length > 0 ? managers.join(", ") : "unknown";
}

const KNOWN_LIFECYCLE_STATES = new Set([
  "discovered",
  "already_satisfied",
  "planned",
  "awaiting_approval",
  "approved",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "blocked",
  "verification_failed",
  "requires_manual_action"
]);

function knownLifecycleState(state: string): string {
  return KNOWN_LIFECYCLE_STATES.has(state) ? state : "unknown";
}

function computeOverallStatus(
  plan: SetupPlan | null,
  warningCount: number,
  dependencyProblems: number,
  executionRun: ExecutionRun | null
): { label: string; tone: string } {
  if (executionRun?.operations.some((operation) => operation.probeStatus === "blocked-by-policy") ||
      (plan?.repair?.summary.blockedByPolicy ?? 0) > 0) {
    return { label: "Blocked by policy", tone: "blocked" };
  }
  if (plan?.summary.readiness === "blocked" || executionRun?.status === "blocked") {
    return { label: "Blocked", tone: "blocked" };
  }
  const hasVerificationFailure = Object.values(executionRun?.actionStates ?? {})
    .some((state) => state === "verification_failed");
  const hasRepairProblems = Boolean(
    plan?.repair && (
      plan.repair.summary.missing > 0 ||
      plan.repair.summary.incompatible > 0 ||
      plan.repair.summary.conflicts > 0 ||
      plan.repair.conflicts.length > 0
    )
  );
  if (executionRun?.status === "failed" ||
      hasVerificationFailure ||
      hasRepairProblems ||
      dependencyProblems > 0 ||
      (plan?.summary.confirmedProblems ?? 0) > 0 ||
      warningCount > 0) {
    return { label: "Needs attention", tone: "warning" };
  }
  if (plan?.summary.readiness === "ready") {
    return { label: "Healthy", tone: "ready" };
  }
  return { label: "Unknown", tone: "unknown" };
}

function baseName(filePath: string): string {
  const parts = filePath.split(/[\\/]/u).filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

function relativeLabel(workspaceRoot: string, targetPath: string): string {
  const normalizedRoot = workspaceRoot.replace(/[\\/]+$/u, "");
  const normalizedTarget = targetPath.replace(/[\\/]+$/u, "");
  if (normalizedTarget.toLowerCase() === normalizedRoot.toLowerCase()) {
    return "root";
  }
  if (normalizedTarget.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}\\`) ||
      normalizedTarget.toLowerCase().startsWith(`${normalizedRoot.toLowerCase()}/`)) {
    return normalizedTarget.slice(normalizedRoot.length + 1).replace(/\\/gu, "/");
  }
  return targetPath;
}

function formatOperation(operation: SetupPlanAction["operation"]): string {
  return JSON.stringify(operation, null, 2)
    .replace(/(bearer\s+)[A-Za-z0-9._~-]+/giu, "$1[REDACTED]")
    .replace(
      /((?:api[_-]?key|token|secret|password|authorization)\s*[:=]\s*)([^\s,;]+)/giu,
      "$1[REDACTED]"
    );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode><Dashboard /></StrictMode>
);
