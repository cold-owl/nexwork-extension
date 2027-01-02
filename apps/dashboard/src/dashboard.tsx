import { StrictMode, useEffect, useState } from "react";
import type { ReactElement } from "react";
import { createRoot } from "react-dom/client";
import {
  isIncomingMessage,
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
import { computeOverallStatus, groupSetupActions } from "./presentation.js";

declare const acquireVsCodeApi: () => {
  postMessage(message:
    | { type: "ready" }
    | { type: "scan" }
    | { type: "cancel-scan" }
    | { type: "exclude-action"; planId: string; actionId: string }
    | { type: "include-action"; planId: string; actionId: string }
    | { type: "set-optional-actions-excluded"; planId: string; excluded: boolean }
    | { type: "approve-and-run"; planId: string }
    | { type: "cancel-execution" }): void;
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
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [executing, setExecuting] = useState(false);
  const [cancellingExecution, setCancellingExecution] = useState(false);
  const [projectFilter, setProjectFilter] = useState("");
  const [activeTab, setActiveTab] = useState<"overview" | "environment" | "dependencies" | "maintenance">("overview");

  useEffect(() => {
    const listener = (event: MessageEvent<unknown>): void => {
      if (!isIncomingMessage(event.data)) {
        setError("Rejected invalid dashboard message.");
        setScanning(false);
        setExecuting(false);
        setCancellingExecution(false);
        return;
      }
      const message = event.data;
      if (message.type === "scan-result") {
        setReport(message.report);
        setDependencies(message.dependencies);
        setEnvironmentInventory(message.environmentInventory ?? null);
        setPlan(message.plan);
        setExecutionRun((current) => (current?.planId === message.plan.id ? current : null));
        setError(null);
        setScanning(false);
      } else if (message.type === "scan-error") {
        setError(message.message);
        setScanning(false);
        setExecuting(false);
        setCancellingExecution(false);
      } else if (message.type === "scan-started") {
        setScanning(true);
        setError(null);
      } else if (message.type === "scan-cancelled") {
        setScanning(false);
      } else if (message.type === "execution-finalizing") {
        setExecuting(false);
        setCancellingExecution(false);
        setExecutionProgress(null);
      } else if (message.type === "plan-updated") {
        setPlan(message.plan);
      } else if (message.type === "execution-result") {
        setExecutionRun(message.run);
        setExecutionProgress(null);
        setExecuting(false);
        setCancellingExecution(false);
      } else if (message.type === "execution-progress") {
        setExecutionProgress(message.progress);
        setExecuting(true);
      } else if (message.type === "history-result") {
        setHistory(message.records);
        setHistoryLoaded(true);
      }
    };
    window.addEventListener("message", listener);
    vscode.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", listener);
  }, []);


  const scan = (): void => {
    setScanning(true);
    setError(null);
    vscode.postMessage({ type: "scan" });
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

  const setOptionalActionsExcluded = (excluded: boolean): void => {
    if (plan) {
      vscode.postMessage({
        type: "set-optional-actions-excluded",
        planId: plan.id,
        excluded
      });
    }
  };

  const approveAndRun = (): void => {
    if (!plan || plan.stale) return;
    setExecuting(true);
    setCancellingExecution(false);
    setError(null);
    vscode.postMessage({ type: "approve-and-run", planId: plan.id });
  };

  const cancelScan = (): void => {
    vscode.postMessage({ type: "cancel-scan" });
  };

  const cancelExecution = (): void => {
    if (!executing || cancellingExecution) return;
    setCancellingExecution(true);
    vscode.postMessage({ type: "cancel-execution" });
  };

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
  const dependencyUnknownCount = dependencies?.summary.unknown ?? 0;
  const activeExecutionRun = executionRun && plan && executionRun.planId === plan.id
    ? executionRun
    : null;
  const overallStatus = computeOverallStatus(
    plan,
    importantWarningCount,
    dependencyProblemCount,
    dependencyUnknownCount,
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
  const pathDirectories = environmentInventory?.pathDirectories ?? [];
  const pathConflicts = environmentInventory?.pathConflicts ?? [];
  const pathExecutableCount = environmentInventory?.observations.filter((item) => item.source === "executable").length ?? 0;
  const environmentVariableReferences = report?.metadata?.environmentVariableReferences ?? [];
  const environmentVariableTemplateNames = new Set(
    (report?.metadata?.environmentVariableNames ?? []).map((name) => name.toLowerCase())
  );
  const environmentVariablesNotInTemplates = [...new Set(
    environmentVariableReferences
      .filter((reference) => !environmentVariableTemplateNames.has(reference.name.toLowerCase()))
      .map((reference) => reference.name)
  )].sort();
  const unhealthyPathDirectories = pathDirectories.filter((item) =>
    item.status !== "scanned" || item.brokenSymlinks > 0 || item.truncated
  );
  const actionGroups = plan
    ? groupSetupActions(plan.actions)
    : { changes: [], checks: [], excluded: [] };
  const optionalActions = plan?.actions.filter((action) => action.optional && action.excludable) ?? [];
  const allOptionalActionsExcluded = optionalActions.length > 0 &&
    optionalActions.every((action) => action.excluded);
  const recentHistory = history.slice(-20).reverse();

  return (
    <main aria-label="Nexwork DevSetup dashboard">
      <header>
        <div>
          <p className="eyebrow">NEXWORK DEVSETUP</p>
          <h1>Development environment</h1>
          <p className="tagline">Detect missing tools, resolve project requirements, and keep your development environment working.</p>
        </div>
        {scanning ? (
          <button type="button" className="secondary-button" onClick={cancelScan}>
            Cancel scan
          </button>
        ) : (
          <button
            type="button"
            onClick={report && plan && !plan.stale
              ? () => setActiveTab("maintenance")
              : scan}
            disabled={executing}
          >
            {executing
              ? "Applying setup…"
              : report && plan && !plan.stale
                ? "Review setup"
                : report ? "Rescan environment" : "Prepare environment"}
          </button>
        )}
      </header>

      {report && (
        <nav className="dashboard-nav" aria-label="Development environment sections" role="group">
          {([
            ["overview", "Overview"],
            ["environment", "Environment"],
            ["dependencies", "Dependencies"],
            ["maintenance", "Maintenance"]
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              className="dashboard-tab"
              aria-pressed={activeTab === id}
              onClick={() => setActiveTab(id)}
            >
              {label}
            </button>
          ))}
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
        <section className="empty" aria-label="Development environment not prepared">
          <h2>Prepare this development environment</h2>
          <p>Nexwork checks project requirements and available development tools first. Scanning is read-only: it does not install software or change project files.</p>
          <p className="muted-summary">Open a project folder, then select <strong>Prepare environment</strong>.</p>
        </section>
      )}
      {!report && historyLoaded && history.length > 0 && (
        <details className="panel history-archive">
          <summary>Previous activity ({history.length})</summary>
          <div className="history-list">
            {recentHistory.map((record) => (
              <article key={record.operationId}>
                <div className="operation-heading">
                  <strong>{record.actionId}</strong>
                  <span className={`badge badge-${record.status}`}>{formatJournalStatus(record)}</span>
                  <small>{new Date(record.startedAt).toLocaleString()}</small>
                </div>
                {record.error && <p className="stale-warning">{record.error}</p>}
              </article>
            ))}
          </div>
        </details>
      )}
      {report && (
        <>
          {activeTab === "overview" && (
          <section className="panel workspace-overview" id="dashboard-panel-overview" aria-label="Workspace overview">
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
              <details className="analysis-warnings">
                <summary>
                  Detected {dependencyProblemCount} dependency issues and {importantWarningCount} scan notes
                </summary>
                <div className="analysis-warning-content">
                  {dependencyProblemCount > 0 && dependencies && (
                    <p>
                      Dependencies: {dependencies.summary.missing} missing, {dependencies.summary.mismatches} mismatched,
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
              </details>
            )}
          </section>
          )}

          {activeTab === "environment" && environmentInventory && (
            <section className="panel environment-section" id="dashboard-panel-environment">
              <div className="section-heading">
                <div>
                  <h2>Environment inventory</h2>
                  <span className="muted-summary">
                    {environmentInventory.matches.length} recognised catalogue entries · {environmentInventory.summary.unrecognizedObservations} unrecognised observations
                  </span>
                </div>
              </div>
              <div className="advanced-section-body">
              <p className="muted-summary">
                Read-only evidence combines project manifests, PATH executables, environment-template keys and static environment-variable references in source/configuration files. These references are hints, not proof that a variable is required or configured; successful probes confirm the selected executable.
              </p>

              {environmentVariableReferences.length > 0 && (
                <details className="environment-path-conflicts">
                  <summary>Project environment references ({environmentVariableReferences.length})</summary>
                  <p className="muted-summary">
                    Static names found in source/configuration files. Values are not read. A reference is not proof that a variable is mandatory.
                  </p>
                  <div className="chips">
                    {environmentVariableReferences.slice(0, 200).map((reference, index) => (
                      <span key={`env-reference-${reference.location}-${reference.name}-${index}`} title={reference.location}>
                        {reference.name}
                      </span>
                    ))}
                  </div>
                  {environmentVariableReferences.length > 200 && (
                    <p className="muted-summary">Showing the first 200 source references.</p>
                  )}
                  {environmentVariablesNotInTemplates.length > 0 && (
                    <p className="muted-summary">
                      Not found in scanned example/sample/template files ({environmentVariablesNotInTemplates.length} unique names): {environmentVariablesNotInTemplates.slice(0, 40).join(", ")}
                      {environmentVariablesNotInTemplates.length > 40 ? ", …" : ""}
                    </p>
                  )}
                </details>
              )}
              <div className="environment-host-summary" aria-label="Host and PATH inventory">
                <span>Extension runtime <strong>{environmentInventory.hostPlatform ?? "unknown"} · {environmentInventory.runtimeArchitecture ?? "unknown"}</strong></span>
                <span>PATH directories <strong>{pathDirectories.filter((item) => item.status === "scanned").length}/{pathDirectories.length}</strong></span>
                <span>Executable candidates <strong>{pathExecutableCount}</strong></span>
                <span>Shadowing conflicts <strong>{pathConflicts.length}</strong></span>
              </div>
              {pathConflicts.length > 0 && (
                <details className="environment-path-conflicts">
                  <summary>PATH shadowing detected ({pathConflicts.length})</summary>
                  <div className="project-cards">
                    {pathConflicts.slice(0, 100).map((conflict) => (
                      <article className="project-card" key={conflict.name}>
                        <strong>{conflict.name}</strong>
                        <p className="muted-summary">Effective command (earliest PATH/PATHEXT match)</p>
                        <code>{conflict.effectivePath}</code>
                        <p className="muted-summary">Shadowed candidates</p>
                        <ul>
                          {conflict.shadowedPaths.map((candidate) => <li key={candidate}><code>{candidate}</code></li>)}
                        </ul>
                      </article>
                    ))}
                  </div>
                  {pathConflicts.length > 100 && <p className="muted-summary">Showing the first 100 conflicts.</p>}
                </details>
              )}
              {unhealthyPathDirectories.length > 0 && (
                <details className="environment-path-conflicts">
                  <summary>PATH locations needing attention ({unhealthyPathDirectories.length})</summary>
                  <div className="project-cards">
                    {unhealthyPathDirectories.slice(0, 100).map((directory) => (
                      <article className="project-card" key={directory.path}>
                        <strong>PATH #{directory.order + 1} · {directory.status}</strong>
                        <code>{directory.path}</code>
                        <p className="muted-summary">
                          Scope hint: {directory.installationScope} · {directory.scannedFiles} files inspected · {directory.executablesFound} executable candidates · {directory.brokenSymlinks} broken symlink targets
                        </p>
                        {directory.error && <p className="stale-warning">{directory.error}</p>}
                        {directory.truncated && <p className="stale-warning">This location reached its scan limit.</p>}
                      </article>
                    ))}
                  </div>
                </details>
              )}
              <details className="environment-path-conflicts">
                <summary>PATH directories scanned ({pathDirectories.length})</summary>
                <div className="project-cards">
                  {pathDirectories.map((directory) => (
                    <article className="project-card" key={directory.path}>
                      <strong>PATH #{directory.order + 1} · {directory.status}</strong>
                      <code>{directory.path}</code>
                      <p className="muted-summary">
                        Scope hint: {directory.installationScope} · {directory.scannedFiles} files inspected · {directory.executablesFound} executable candidates
                      </p>
                    </article>
                  ))}
                </div>
              </details>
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
              {(environmentInventory.versionManagers?.length ?? 0) > 0 && (
                <details>
                  <summary>Version managers ({environmentInventory.versionManagers?.length ?? 0})</summary>
                  <div className="project-cards">
                    {environmentInventory.versionManagers?.map((manager) => (
                      <article className="project-card" key={manager.id}>
                        <div className="workspace-overview-heading">
                          <strong>{manager.name}</strong>
                          <span className="badge">{manager.status}</span>
                        </div>
                        <p className="muted-summary">
                          {manager.probeId}{manager.version ? ` · version ${manager.version}` : ""} · {manager.summary}
                        </p>
                        {manager.resolvedExecutable && <code>{manager.resolvedExecutable}</code>}
                        {manager.managedVersions.length > 0 && (
                          <ul>
                            {manager.managedVersions.map((managed, index) => (
                              <li key={`${managed.tool}-${managed.version}-${managed.state}-${index}`}>
                                <strong>{managed.tool}</strong> {managed.version}
                                <span className="muted-summary"> · {managed.state}</span>
                              </li>
                            ))}
                          </ul>
                        )}
                        {manager.error && <p className="muted-summary">{manager.error}</p>}
                      </article>
                    ))}
                  </div>
                </details>
              )}
              {(environmentInventory.nativeEvidence?.length ?? 0) > 0 && (
                <details>
                  <summary>Native SDK and library evidence ({environmentInventory.nativeEvidence?.length ?? 0})</summary>
                  <p className="muted-summary">
                    Read-only file discovery only. Finding headers, libraries or package metadata does not prove that this compiler can build or link against them.
                  </p>
                  <div className="project-cards">
                    {environmentInventory.nativeEvidence?.map((item) => (
                      <article className="project-card" key={item.entryId}>
                        <div className="workspace-overview-heading">
                          <strong>{item.entryName}</strong>
                          <span className="badge">{item.status.replaceAll("-", " ")}</span>
                        </div>
                        <p className="muted-summary">{item.summary}</p>
                        {item.headers.length > 0 && (
                          <p className="muted-summary">
                            Headers ({item.headers.length}): {item.headers.slice(0, 3).join(" · ")}
                            {item.headers.length > 3 ? ` · +${item.headers.length - 3} more` : ""}
                          </p>
                        )}
                        {item.libraries.length > 0 && (
                          <p className="muted-summary">
                            Libraries ({item.libraries.length}): {item.libraries.slice(0, 3).join(" · ")}
                            {item.libraries.length > 3 ? ` · +${item.libraries.length - 3} more` : ""}
                          </p>
                        )}
                        {item.packageConfigs.length > 0 && (
                          <p className="muted-summary">
                            Package configs ({item.packageConfigs.length}): {item.packageConfigs.slice(0, 3).join(" · ")}
                            {item.packageConfigs.length > 3 ? ` · +${item.packageConfigs.length - 3} more` : ""}
                          </p>
                        )}
                        {item.versionFiles.length > 0 && (
                          <p className="muted-summary">
                            Version markers ({item.versionFiles.length}): {item.versionFiles.slice(0, 3).join(" · ")}
                            {item.versionFiles.length > 3 ? ` · +${item.versionFiles.length - 3} more` : ""}
                          </p>
                        )}
                        <p className="muted-summary">Build/link verification: not performed.</p>
                      </article>
                    ))}
                  </div>
                </details>
              )}
              {environmentInventory.probes.length > 0 && (
                <details>
                  <summary>Read-only tool checks ({environmentInventory.probes.length})</summary>
                  <div className="project-cards">
                    {environmentInventory.probes.map((probe) => (
                      <article className="project-card" key={`${probe.entryId}-${probe.probeId}-${probe.candidatePath ?? "effective"}`}>
                        <div className="workspace-overview-heading">
                          <strong>{probe.entryName}</strong>
                          <span className={`badge badge-status-${probe.status === "available" ? "ready" : probe.status === "incompatible" ? "warning" : "unknown"}`}>
                            {probe.status}
                          </span>
                        </div>
                        <p className="muted-summary">
                          {probe.probeId}{probe.version ? ` · version ${probe.version}` : ""}
                          {probe.isShadowed ? ` · shadowed PATH #${(probe.pathOrder ?? 0) + 1}` : ""}
                        </p>
                        {(probe.candidatePath ?? probe.resolvedExecutable) && <code>{probe.candidatePath ?? probe.resolvedExecutable}</code>}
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
                      Support level: {match.lifecycle} · {match.observations.length} evidence {match.observations.length === 1 ? "item" : "items"}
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
                          {observation.installationScope ? ` · ${observation.installationScope}` : ""}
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
                Discovery records executable names, environment-variable names and static source/configuration references only. It never reads `.env` values, records secrets, evaluates project code or runs unknown executables. Static references are bounded and may be incomplete.
              </p>
              </div>
            </section>
          )}
          {activeTab === "environment" && !environmentInventory && (
            <section className="panel" id="dashboard-panel-environment">
              <h2>Environment inventory unavailable</h2>
              <p className="muted-summary">Run a fresh environment scan to inspect available tools and executable versions.</p>
            </section>
          )}

          {activeTab === "dependencies" && (
          <section className="panel" id="dashboard-panel-dependencies" aria-label="Dependencies and projects">
            <div className="section-heading">
              <div>
                <h2>Dependencies</h2>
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
          )}

          {activeTab === "maintenance" && plan && (
            <section className="panel setup-center" id="dashboard-panel-maintenance">
              <div className="setup-heading">
                <div>
                  <p className="eyebrow">REVIEW WORK</p>
                  <h2>Maintenance and setup</h2>
                  <p className="setup-intro">
                    {actionGroups.changes.length} changes to review · {actionGroups.checks.length} optional checks
                  </p>
                </div>
              </div>
              {plan.stale && (
                <p className="stale-warning" role="alert">
                  This review is out of date. Scan the workspace again before applying changes.
                </p>
              )}
              <p className="muted-summary setup-flow-note">
                Read-only checks run automatically. Review the included changes and their security notes before approving the whole run.
              </p>
              {plan.repair && (
                <details className="advanced-section repair-advanced">
                  <summary className="advanced-summary">
                    <span>Advanced: environment requirements and repair details</span>
                    <small>{plan.repair.summary.totalRequirements} requirements · {plan.repair.summary.conflicts} conflicts</small>
                  </summary>
                  <div className="advanced-section-body">
                    <RepairRequirementsPanel
                      workspaceRoot={report.workspaceRoot}
                      repair={plan.repair}
                    />
                  </div>
                </details>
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
                    <small>Current step: {executionProgress.currentActionId}</small>
                  )}
                </div>
              )}
              {executionRun && (
                <div className="execution-status">
                  <div className="execution-status-heading">
                    <div>
                      <p className="eyebrow">LATEST RUN</p>
                      <h3>Result</h3>
                    </div>
                    <span className={`badge badge-${executionRun.status}`}>{executionRun.status}</span>
                  </div>
                  {executionRun.cancelled && <p className="muted-summary">Cancellation was requested.</p>}
                  {executionRun.error && <p className="stale-warning">{executionRun.error}</p>}
                  <p className="muted-summary">
                    {executionRun.operations.filter((operation) => operation.status === "succeeded").length} completed ·{" "}
                    {executionRun.operations.filter((operation) => operation.status === "failed" || operation.status === "blocked").length} need attention ·{" "}
                    {executionRun.operations.filter((operation) => operation.status === "skipped").length} skipped
                  </p>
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
                          </div>
                          {operation.verificationDetails && <p>{operation.verificationDetails}</p>}
                          {operation.error && <p className="stale-warning">{operation.error}</p>}
                          {(operation.stdout || operation.stderr) && (
                            <details className="operation-output">
                              <summary>Show command output</summary>
                              {operation.stdout && <pre>{operation.stdout}</pre>}
                              {operation.stderr && <pre>{operation.stderr}</pre>}
                            </details>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </div>
              )}
              {historyLoaded && (
                <details className="history-archive">
                  <summary>Recent activity ({history.length})</summary>
                  {history.length === 0 ? (
                    <p>No operations have been recorded yet.</p>
                  ) : (
                    <div className="history-list">
                      {recentHistory.map((record) => (
                        <article key={record.operationId}>
                          <div className="operation-heading">
                            <strong>{record.actionId}</strong>
                            <span className={`badge badge-${record.status}`}>{formatJournalStatus(record)}</span>
                            <small>{new Date(record.startedAt).toLocaleString()}</small>
                          </div>
                          {record.exitCode !== undefined && <p>Exit code: {record.exitCode}</p>}
                          {record.error && <p className="stale-warning">{record.error}</p>}
                          {(record.stdout || record.stderr) && (
                            <details className="operation-output">
                              <summary>Show command output</summary>
                              {record.stdout && <pre>{record.stdout}</pre>}
                              {record.stderr && <pre>{record.stderr}</pre>}
                            </details>
                          )}
                        </article>
                      ))}
                    </div>
                  )}
                </details>
              )}
              {actionGroups.changes.length > 0 ? (
                <section className="action-group">
                  <div className="action-group-heading">
                    <div>
                      <h3>Fixes and changes</h3>
                      <p>Includes detected problems and actions that need approval.</p>
                    </div>
                    <strong>{actionGroups.changes.length}</strong>
                  </div>
                  <div className="action-list">
                    {actionGroups.changes.map((action) => (
                      <SetupAction
                        key={action.id}
                        workspaceRoot={report.workspaceRoot}
                        action={action}
                        lifecycleState={
                          activeExecutionRun?.actionStates?.[action.id] ??
                          plan.repair?.actionStates?.[action.id]
                        }
                        disabled={executing || scanning}
                        onExclude={() => excludeAction(action.id)}
                        onInclude={() => includeAction(action.id)}
                      />
                    ))}
                  </div>
                </section>
              ) : (
                <p className="muted-summary">No required changes were identified.</p>
              )}
              {actionGroups.checks.length > 0 && (
                <details className="action-group secondary-action-group">
                  <summary>Checks and recommendations ({actionGroups.checks.length})</summary>
                  <div className="action-list">
                    {actionGroups.checks.map((action) => (
                      <SetupAction
                        key={action.id}
                        workspaceRoot={report.workspaceRoot}
                        action={action}
                        lifecycleState={
                          activeExecutionRun?.actionStates?.[action.id] ??
                          plan.repair?.actionStates?.[action.id]
                        }
                        disabled={executing || scanning}
                        onExclude={() => excludeAction(action.id)}
                        onInclude={() => includeAction(action.id)}
                      />
                    ))}
                  </div>
                </details>
              )}
              {actionGroups.excluded.length > 0 && (
                <details className="action-group secondary-action-group excluded-action-group">
                  <summary>Skipped suggestions ({actionGroups.excluded.length})</summary>
                  <div className="action-list">
                    {actionGroups.excluded.map((action) => (
                      <SetupAction
                        key={action.id}
                        workspaceRoot={report.workspaceRoot}
                        action={action}
                        lifecycleState={
                          activeExecutionRun?.actionStates?.[action.id] ??
                          plan.repair?.actionStates?.[action.id]
                        }
                        disabled={executing || scanning}
                        onExclude={() => excludeAction(action.id)}
                        onInclude={() => includeAction(action.id)}
                      />
                    ))}
                  </div>
                </details>
              )}
              <div className="execution-controls" role="group" aria-label="Apply reviewed setup">
                {optionalActions.length > 0 && (
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => setOptionalActionsExcluded(!allOptionalActionsExcluded)}
                    disabled={executing || scanning || plan.stale}
                    aria-label={allOptionalActionsExcluded ? "Restore all optional actions" : "Skip all optional actions"}
                  >
                    {allOptionalActionsExcluded ? "Restore optional actions" : `Skip all optional (${optionalActions.length})`}
                  </button>
                )}
                <span className="muted-summary">{plan.summary.includedActions} actions selected</span>
                <button
                  type="button"
                  onClick={approveAndRun}
                  disabled={executing || scanning || plan.stale || plan.summary.includedActions === 0}
                >
                  {executing ? "Applying…" : "Approve & Run"}
                </button>
                <button type="button" onClick={cancelExecution} disabled={!executing || cancellingExecution}>
                  {cancellingExecution ? "Cancelling…" : "Cancel"}
                </button>
              </div>
            </section>
          )}

          {activeTab === "environment" && (
          <details className="panel technical-details">
            <summary>Advanced: technical details</summary>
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
          )}
          {activeTab === "overview" && (
            <p className="timestamp">Scanned {new Date(report.scannedAt).toLocaleString()}</p>
          )}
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
  disabled: boolean;
  onExclude(): void;
  onInclude(): void;
}): ReactElement {
  const { workspaceRoot, action, lifecycleState, disabled, onExclude, onInclude } = props;
  const category = actionCategory(action);
  return (
    <details className={`setup-action ${action.excluded ? "excluded" : ""}`}>
      <summary className="setup-action-summary">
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
            {(action.approval === "required" || action.approval === "explicit") && (
              <p className="inline-disclosure">{action.securityDisclosure}</p>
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
            {(action.approval === "required" || action.approval === "explicit") && (
              <span className="approval-needed">Approval needed</span>
            )}
          </div>
        </div>
      </summary>
      {action.excludable && action.optional && (
        <div className="action-controls">
          {action.excluded ? (
            <button type="button" onClick={onInclude} disabled={disabled}>
              Include in setup
            </button>
          ) : (
            <button type="button" onClick={onExclude} disabled={disabled}>
              Skip optional action
            </button>
          )}
        </div>
      )}
      <details className="action-details-disclosure">
        <summary>Technical details and diagnostic evidence</summary>
        <div className="action-details">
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
      </details>
    </details>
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
