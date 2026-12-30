'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useAuth } from '@/context/AuthContext';
import { apiFetch } from '@/lib/api';
import {
  Mail,
  Clock,
  Send,
  Save,
  Eye,
  Server,
  CheckCircle2,
  XCircle,
  AlertCircle,
  Plus,
  X,
  RefreshCw,
  FileSpreadsheet,
  Users,
  ShieldCheck,
  Pencil,
  Lock,
  Loader2,
  Timer,
} from 'lucide-react';

interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  rejectUnauthorized: boolean;
  user: string;
  pass: string;
  hasPassword?: boolean;
}

interface FromConfig {
  name: string;
  address: string;
}

interface ScheduledReportConfig {
  id: string;
  name: string;
  description?: string;
  enabled: boolean;
  sendTime: string;
  thresholdDays?: number;
  subject: string;
  to: string[];
  cc: string[];
  lastRunAt: string | null;
  lastStatus: string | null;
  lastError: string | null;
  lastRowCount: number;
  lastTriggeredBy: string | null;
}

interface EmailSchedulerConfig {
  enabled: boolean;
  timezone: string;
  smtp: SmtpConfig;
  from: FromConfig;
  reports: ScheduledReportConfig[];
}

interface ActiveScheduleInfo {
  active: boolean;
  cronExpr: string;
  sendTime: string;
  timezone: string;
}

interface PreviewData {
  reportId: string;
  subject: string;
  html: string;
  fileName: string;
  rowCount: number;
  summaryGroupCount: number;
  generatedAt: string;
}

function cloneConfig<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj));
}

function getNextRunCountdown(sendTime: string, nowMs: number): string | null {
  const match = String(sendTime || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hh = parseInt(match[1], 10);
  const mm = parseInt(match[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;

  // Compute current time-of-day in Asia/Kolkata (IST, UTC+05:30)
  const istOffsetMs = 5.5 * 60 * 60 * 1000;
  const nowIst = new Date(nowMs + istOffsetMs);
  const curSecs =
    nowIst.getUTCHours() * 3600 + nowIst.getUTCMinutes() * 60 + nowIst.getUTCSeconds();
  const targetSecs = hh * 3600 + mm * 60;
  let diffSecs = targetSecs - curSecs;
  if (diffSecs <= 0) diffSecs += 24 * 3600;

  const h = Math.floor(diffSecs / 3600);
  const m = Math.floor((diffSecs % 3600) / 60);
  const s = diffSecs % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(h)}h ${pad(m)}m ${pad(s)}s`;
}

function EmailChipInput({
  label,
  values,
  placeholder,
  disabled = false,
  onChange,
}: {
  label: string;
  values: string[];
  placeholder: string;
  disabled?: boolean;
  onChange: (next: string[]) => void;
}) {
  const [draft, setDraft] = useState('');

  const commitDraft = () => {
    if (disabled) return;
    const raw = draft.trim();
    if (!raw) return;
    const parts = raw
      .split(/[;,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const merged = [...values];
    for (const p of parts) {
      if (!merged.some((e) => e.toLowerCase() === p.toLowerCase())) {
        merged.push(p);
      }
    }
    onChange(merged);
    setDraft('');
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (disabled) return;
    if (e.key === 'Enter' || e.key === ',' || e.key === ';') {
      e.preventDefault();
      commitDraft();
    } else if (e.key === 'Backspace' && !draft && values.length > 0) {
      onChange(values.slice(0, -1));
    }
  };

  const removeEmail = (email: string) => {
    if (disabled) return;
    onChange(values.filter((v) => v !== email));
  };

  return (
    <div className="mb-3">
      <label className="form-label fw-semibold small text-secondary mb-1 d-flex align-items-center gap-1">
        <Users size={13} /> {label}
        <span className="text-muted fw-normal">({values.length})</span>
      </label>
      <div
        className={`d-flex flex-wrap align-items-center gap-1 p-2 rounded border ${disabled ? 'bg-light' : 'bg-white'}`}
        style={{ minHeight: '42px', borderColor: '#cbd5e1' }}
      >
        {values.length === 0 && disabled && (
          <span className="text-muted small fst-italic px-1">None configured</span>
        )}
        {values.map((email) => (
          <span
            key={email}
            className="badge d-inline-flex align-items-center gap-1 fw-medium"
            style={{
              backgroundColor: '#eff6ff',
              color: '#1d4ed8',
              border: '1px solid #bfdbfe',
              padding: '5px 8px',
              fontSize: '12px',
              borderRadius: '6px',
            }}
          >
            {email}
            {!disabled && (
              <button
                type="button"
                onClick={() => removeEmail(email)}
                className="btn p-0 border-0 bg-transparent text-primary d-inline-flex align-items-center"
                title={`Remove ${email}`}
                aria-label={`Remove ${email}`}
              >
                <X size={12} />
              </button>
            )}
          </span>
        ))}
        {!disabled && (
          <div className="d-flex align-items-center flex-grow-1 gap-1" style={{ minWidth: '180px' }}>
            <input
              type="text"
              className="form-control form-control-sm border-0 shadow-none p-1"
              value={draft}
              placeholder={values.length === 0 ? placeholder : 'Add another email...'}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={handleKeyDown}
              onBlur={commitDraft}
            />
            {draft.trim() && (
              <button
                type="button"
                className="btn btn-sm btn-outline-primary py-0 px-2"
                onClick={commitDraft}
                title="Add email"
              >
                <Plus size={13} />
              </button>
            )}
          </div>
        )}
      </div>
      {!disabled && (
        <div className="form-text" style={{ fontSize: '11px' }}>
          Press Enter, comma, or semicolon to add multiple email addresses (one email is sent to all recipients).
        </div>
      )}
    </div>
  );
}

export default function EmailSchedulerPage() {
  const router = useRouter();
  const { isAdmin, isLoading: authLoading } = useAuth();

  const [loading, setLoading] = useState(true);
  const [savingTarget, setSavingTarget] = useState<string | null>(null);
  const [editingSmtp, setEditingSmtp] = useState(false);
  const [editingReportIds, setEditingReportIds] = useState<Record<string, boolean>>({});
  const [testingSmtp, setTestingSmtp] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [previewingId, setPreviewingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const [savedConfig, setSavedConfig] = useState<EmailSchedulerConfig | null>(null);
  const [smtpDraft, setSmtpDraft] = useState<{ smtp: SmtpConfig; from: FromConfig } | null>(null);
  const [reportDrafts, setReportDrafts] = useState<Record<string, ScheduledReportConfig>>({});

  const [activeSchedules, setActiveSchedules] = useState<Record<string, ActiveScheduleInfo>>({});
  const [showSmtpPanel, setShowSmtpPanel] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'danger' | 'info'; text: string } | null>(null);
  const [previewData, setPreviewData] = useState<PreviewData | null>(null);

  useEffect(() => {
    if (!authLoading && !isAdmin) {
      router.replace('/app/dashboard');
    }
  }, [authLoading, isAdmin, router]);

  const applySavedConfig = (cfg: EmailSchedulerConfig, schedules?: Record<string, ActiveScheduleInfo>) => {
    setSavedConfig(cfg);
    if (schedules) setActiveSchedules(schedules);
  };

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{
        success: boolean;
        config: EmailSchedulerConfig;
        activeSchedules: Record<string, ActiveScheduleInfo>;
      }>('/email-scheduler/config');
      applySavedConfig(res.config, res.activeSchedules || {});
    } catch (err) {
      setBanner({
        type: 'danger',
        text: err instanceof Error ? err.message : 'Failed to load email scheduler configuration.',
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isAdmin) {
      loadConfig();
    }
  }, [isAdmin, loadConfig]);

  const persistConfig = async (payload: EmailSchedulerConfig, targetKey: string, successText: string) => {
    setSavingTarget(targetKey);
    setBanner(null);
    try {
      const res = await apiFetch<{
        success: boolean;
        message: string;
        config: EmailSchedulerConfig;
        activeSchedules: Record<string, ActiveScheduleInfo>;
      }>('/email-scheduler/config', {
        method: 'PUT',
        body: JSON.stringify(payload),
      });
      applySavedConfig(res.config, res.activeSchedules || {});
      setBanner({ type: 'success', text: successText || res.message });
      return true;
    } catch (err) {
      setBanner({
        type: 'danger',
        text: err instanceof Error ? err.message : 'Failed to save settings.',
      });
      return false;
    } finally {
      setSavingTarget(null);
    }
  };

  // Toggle global master scheduler immediately
  const handleToggleMaster = async (nextEnabled: boolean) => {
    if (!savedConfig) return;
    await persistConfig(
      { ...savedConfig, enabled: nextEnabled },
      'master',
      nextEnabled ? 'Automated Email Scheduler enabled.' : 'Automated Email Scheduler paused.'
    );
  };

  // Independent SMTP Edit / Cancel / Save
  const handleEditSmtp = () => {
    if (!savedConfig) return;
    setBanner(null);
    setShowSmtpPanel(true);
    setSmtpDraft({
      smtp: cloneConfig(savedConfig.smtp),
      from: cloneConfig(savedConfig.from),
    });
    setEditingSmtp(true);
  };

  const handleCancelSmtp = () => {
    setEditingSmtp(false);
    setSmtpDraft(null);
    setBanner(null);
  };

  const handleSaveSmtp = async () => {
    if (!savedConfig || !smtpDraft) return;
    const ok = await persistConfig(
      {
        ...savedConfig,
        smtp: smtpDraft.smtp,
        from: smtpDraft.from,
      },
      'smtp',
      'SMTP relay settings saved.'
    );
    if (ok) {
      setEditingSmtp(false);
      setSmtpDraft(null);
    }
  };

  // Independent Report Edit / Cancel / Save
  const handleEditReport = (report: ScheduledReportConfig) => {
    setBanner(null);
    setReportDrafts((prev) => ({
      ...prev,
      [report.id]: cloneConfig(report),
    }));
    setEditingReportIds((prev) => ({ ...prev, [report.id]: true }));
  };

  const handleCancelReport = (reportId: string) => {
    setEditingReportIds((prev) => ({ ...prev, [reportId]: false }));
    setReportDrafts((prev) => {
      const next = { ...prev };
      delete next[reportId];
      return next;
    });
    setBanner(null);
  };

  const updateReportDraft = (reportId: string, patch: Partial<ScheduledReportConfig>) => {
    setReportDrafts((prev) => {
      const current = prev[reportId];
      if (!current) return prev;
      return {
        ...prev,
        [reportId]: { ...current, ...patch },
      };
    });
  };

  const handleSaveReport = async (reportId: string) => {
    if (!savedConfig) return;
    const draft = reportDrafts[reportId];
    if (!draft) return;
    const nextReports = savedConfig.reports.map((r) => (r.id === reportId ? draft : r));
    const ok = await persistConfig(
      { ...savedConfig, reports: nextReports },
      reportId,
      `"${draft.name}" saved and schedule reloaded.`
    );
    if (ok) {
      handleCancelReport(reportId);
    }
  };

  const handleTestSmtp = async () => {
    setTestingSmtp(true);
    setBanner(null);
    try {
      const res = await apiFetch<{ success: boolean; message: string }>(
        '/email-scheduler/test-connection',
        { method: 'POST' }
      );
      setBanner({ type: 'success', text: res.message });
    } catch (err) {
      setBanner({
        type: 'danger',
        text: err instanceof Error ? err.message : 'SMTP connection failed.',
      });
    } finally {
      setTestingSmtp(false);
    }
  };

  const handlePreview = async (reportId: string) => {
    setPreviewingId(reportId);
    setBanner(null);
    try {
      const res = await apiFetch<PreviewData & { success: boolean }>(
        `/email-scheduler/preview/${reportId}`,
        { method: 'POST' }
      );
      setPreviewData(res);
    } catch (err) {
      setBanner({
        type: 'danger',
        text: err instanceof Error ? err.message : 'Failed to generate preview.',
      });
    } finally {
      setPreviewingId(null);
    }
  };

  const handleSendNow = async (report: ScheduledReportConfig) => {
    if (report.to.length === 0) {
      setBanner({
        type: 'danger',
        text: `Please add at least one "To" email address for "${report.name}" and save first.`,
      });
      return;
    }

    setSendingId(report.id);
    setBanner(null);
    try {
      const res = await apiFetch<{
        success: boolean;
        message: string;
        config: EmailSchedulerConfig;
      }>(`/email-scheduler/send/${report.id}`, { method: 'POST' });
      if (res.config) applySavedConfig(res.config);
      setBanner({ type: 'success', text: res.message });
    } catch (err) {
      setBanner({
        type: 'danger',
        text: err instanceof Error ? err.message : 'Failed to send email.',
      });
      loadConfig();
    } finally {
      setSendingId(null);
    }
  };

  const formatLastRun = (iso: string | null) => {
    if (!iso) return 'Never';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    return d.toLocaleString();
  };

  if (authLoading || !isAdmin) {
    return null;
  }

  const displayedSmtp = editingSmtp && smtpDraft ? smtpDraft.smtp : savedConfig?.smtp;
  const displayedFrom = editingSmtp && smtpDraft ? smtpDraft.from : savedConfig?.from;

  return (
    <div className="container-fluid px-2 px-md-3 pb-4">
      {/* Header Bar */}
      <div className="d-flex flex-wrap align-items-center justify-content-between gap-3 mb-3">
        <div>
          <h4 className="fw-bold mb-1 d-flex align-items-center gap-2 text-dark">
            <Mail size={22} className="text-primary" />
            Email Scheduler
          </h4>
          <p className="text-muted small mb-0">
            Configure daily automated report emails.
          </p>
        </div>
        <div className="d-flex align-items-center gap-2 flex-wrap">
          <button
            type="button"
            className="btn btn-outline-secondary btn-sm d-inline-flex align-items-center gap-1"
            onClick={() => setShowSmtpPanel((s) => !s)}
          >
            <Server size={14} />
            {showSmtpPanel ? 'Hide SMTP Settings' : 'SMTP Relay Settings'}
          </button>
          <button
            type="button"
            className="btn btn-outline-primary btn-sm d-inline-flex align-items-center gap-1"
            onClick={handleTestSmtp}
            disabled={testingSmtp || editingSmtp}
            title={editingSmtp ? 'Save or cancel SMTP edits first' : 'Test saved SMTP connection'}
          >
            <RefreshCw size={14} className={testingSmtp ? 'spin' : ''} />
            {testingSmtp ? 'Testing...' : 'Test SMTP'}
          </button>
        </div>
      </div>

      {banner && (
        <div
          className={`alert alert-${banner.type} alert-dismissible d-flex align-items-center gap-2 py-2 px-3 small mb-3`}
          role="alert"
        >
          {banner.type === 'success' ? (
            <CheckCircle2 size={16} />
          ) : banner.type === 'danger' ? (
            <XCircle size={16} />
          ) : (
            <AlertCircle size={16} />
          )}
          <div className="flex-grow-1">{banner.text}</div>
          <button
            type="button"
            className="btn-close"
            style={{ fontSize: '10px' }}
            onClick={() => setBanner(null)}
            aria-label="Close"
          />
        </div>
      )}

      {loading || !savedConfig ? (
        <div className="card border-0 shadow-sm p-5 text-center text-muted">
          Loading email scheduler configuration...
        </div>
      ) : (
        <>
          {/* Master Toggle Card */}
          <div className="card border-0 shadow-sm mb-3">
            <div className="card-body py-3 d-flex flex-wrap align-items-center justify-content-between gap-3">
              <div className="d-flex align-items-center gap-3">
                <div className="form-check form-switch m-0">
                  <input
                    className="form-check-input"
                    type="checkbox"
                    id="masterEmailToggle"
                    checked={savedConfig.enabled}
                    disabled={savingTarget === 'master'}
                    onChange={(e) => handleToggleMaster(e.target.checked)}
                    style={{ width: '2.75rem', height: '1.4rem', cursor: 'pointer' }}
                  />
                </div>
                <div>
                  <label htmlFor="masterEmailToggle" className="fw-bold text-dark mb-0" style={{ cursor: 'pointer' }}>
                    Automated Daily Email Scheduler: {savedConfig.enabled ? 'ENABLED' : 'PAUSED'}
                  </label>
                  <div className="small text-muted">
                    SMTP Relay: <strong>{savedConfig.smtp.host}:{savedConfig.smtp.port}</strong> &middot; From:{' '}
                    <strong>
                      {savedConfig.from.name} &lt;{savedConfig.from.address}&gt;
                    </strong>
                  </div>
                </div>
              </div>
              <span
                className={`badge d-inline-flex align-items-center gap-1 px-2 py-1 ${
                  savedConfig.enabled ? 'bg-success-subtle text-success border border-success-subtle' : 'bg-secondary-subtle text-secondary'
                }`}
              >
                <ShieldCheck size={13} />
                {Object.keys(activeSchedules).length} Active Cron Job(s)
              </span>
            </div>
          </div>

          {/* Separate Collapsible SMTP Relay Settings Card */}
          {showSmtpPanel && displayedSmtp && displayedFrom && (
            <div className="card border-0 shadow-sm mb-3">
              <div className="card-header bg-white border-bottom py-2 d-flex flex-wrap align-items-center justify-content-between gap-2">
                <div className="d-flex align-items-center gap-2 fw-bold small text-dark">
                  <Server size={15} className="text-primary" />
                  <span>SMTP Relay Configuration</span>
                  {editingSmtp ? (
                    <span className="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle d-inline-flex align-items-center gap-1">
                      <Pencil size={11} /> Editing
                    </span>
                  ) : (
                    <span className="badge bg-light text-secondary border d-inline-flex align-items-center gap-1">
                      <Lock size={11} /> Read-Only
                    </span>
                  )}
                </div>
                <div className="d-flex align-items-center gap-2">
                  {!editingSmtp ? (
                    <button
                      type="button"
                      className="btn btn-outline-primary btn-sm d-inline-flex align-items-center gap-1 py-1 px-2"
                      onClick={handleEditSmtp}
                    >
                      <Pencil size={13} /> Edit SMTP
                    </button>
                  ) : (
                    <>
                      <button
                        type="button"
                        className="btn btn-outline-secondary btn-sm d-inline-flex align-items-center gap-1 py-1 px-2"
                        onClick={handleCancelSmtp}
                        disabled={savingTarget === 'smtp'}
                      >
                        <X size={13} /> Cancel
                      </button>
                      <button
                        type="button"
                        className="btn btn-success btn-sm d-inline-flex align-items-center gap-1 py-1 px-3"
                        onClick={handleSaveSmtp}
                        disabled={savingTarget === 'smtp'}
                      >
                        <Save size={13} /> {savingTarget === 'smtp' ? 'Saving...' : 'Save SMTP'}
                      </button>
                    </>
                  )}
                </div>
              </div>
              <div className="card-body">
                <fieldset disabled={!editingSmtp} className="border-0 p-0 m-0">
                  <div className="row g-3">
                    <div className="col-md-4">
                      <label className="form-label small fw-semibold mb-1">SMTP Host</label>
                      <input
                        type="text"
                        className="form-control form-control-sm"
                        value={displayedSmtp.host}
                        onChange={(e) =>
                          setSmtpDraft((prev) =>
                            prev ? { ...prev, smtp: { ...prev.smtp, host: e.target.value } } : prev
                          )
                        }
                      />
                    </div>
                    <div className="col-md-2">
                      <label className="form-label small fw-semibold mb-1">Port</label>
                      <input
                        type="number"
                        className="form-control form-control-sm"
                        value={displayedSmtp.port}
                        onChange={(e) =>
                          setSmtpDraft((prev) =>
                            prev
                              ? { ...prev, smtp: { ...prev.smtp, port: parseInt(e.target.value, 10) || 25 } }
                              : prev
                          )
                        }
                      />
                    </div>
                    <div className="col-md-3">
                      <label className="form-label small fw-semibold mb-1">From Display Name</label>
                      <input
                        type="text"
                        className="form-control form-control-sm"
                        value={displayedFrom.name}
                        onChange={(e) =>
                          setSmtpDraft((prev) =>
                            prev ? { ...prev, from: { ...prev.from, name: e.target.value } } : prev
                          )
                        }
                      />
                    </div>
                    <div className="col-md-3">
                      <label className="form-label small fw-semibold mb-1">From Email Address</label>
                      <input
                        type="email"
                        className="form-control form-control-sm"
                        value={displayedFrom.address}
                        onChange={(e) =>
                          setSmtpDraft((prev) =>
                            prev ? { ...prev, from: { ...prev.from, address: e.target.value } } : prev
                          )
                        }
                      />
                    </div>
                    <div className="col-md-4">
                      <label className="form-label small fw-semibold mb-1">SMTP User (Optional)</label>
                      <input
                        type="text"
                        className="form-control form-control-sm"
                        placeholder="Not required for Jabil relay"
                        value={displayedSmtp.user}
                        onChange={(e) =>
                          setSmtpDraft((prev) =>
                            prev ? { ...prev, smtp: { ...prev.smtp, user: e.target.value } } : prev
                          )
                        }
                      />
                    </div>
                    <div className="col-md-4">
                      <label className="form-label small fw-semibold mb-1">SMTP Password (Optional)</label>
                      <input
                        type="password"
                        className="form-control form-control-sm"
                        placeholder="Not required for Jabil relay"
                        value={displayedSmtp.pass}
                        onChange={(e) =>
                          setSmtpDraft((prev) =>
                            prev ? { ...prev, smtp: { ...prev.smtp, pass: e.target.value } } : prev
                          )
                        }
                      />
                    </div>
                    <div className="col-md-4 d-flex align-items-end gap-3 pb-1">
                      <div className="form-check">
                        <input
                          className="form-check-input"
                          type="checkbox"
                          id="smtpSecureCheck"
                          checked={displayedSmtp.secure}
                          onChange={(e) =>
                            setSmtpDraft((prev) =>
                              prev ? { ...prev, smtp: { ...prev.smtp, secure: e.target.checked } } : prev
                            )
                          }
                        />
                        <label className="form-check-label small" htmlFor="smtpSecureCheck">
                          SSL/TLS (Secure)
                        </label>
                      </div>
                    </div>
                  </div>
                </fieldset>
              </div>
            </div>
          )}

          {/* Two Independent Daily Report Cards */}
          <div className="row g-3">
            {savedConfig.reports.map((savedReport, idx) => {
              const isEditingThis = Boolean(editingReportIds[savedReport.id]);
              const report = isEditingThis && reportDrafts[savedReport.id] ? reportDrafts[savedReport.id] : savedReport;
              const isSavingThis = savingTarget === savedReport.id;
              const live = activeSchedules[savedReport.id];
              const isAging = savedReport.id === 'aging_300_plus';

              return (
                <div className="col-lg-6" key={savedReport.id}>
                  <div className="card border-0 shadow-sm h-100">
                    <div className="card-header bg-white border-bottom py-3 d-flex align-items-start justify-content-between gap-2">
                      <div className="d-flex align-items-start gap-2">
                        <div
                          className="rounded d-flex align-items-center justify-content-center flex-shrink-0"
                          style={{
                            width: '36px',
                            height: '36px',
                            backgroundColor: isAging ? '#fef3c7' : '#dbeafe',
                            color: isAging ? '#b45309' : '#1d4ed8',
                          }}
                        >
                          <FileSpreadsheet size={18} />
                        </div>
                        <div>
                          <div className="d-flex align-items-center gap-2 flex-wrap">
                            <span className="badge bg-light text-dark border" style={{ fontSize: '10.5px' }}>
                              Report {idx + 1}
                            </span>
                            <h6 className="fw-bold mb-0 text-dark">{savedReport.name}</h6>
                            {isEditingThis && (
                              <span className="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle" style={{ fontSize: '10px' }}>
                                Editing
                              </span>
                            )}
                          </div>
                          <div className="small text-muted mt-1">{savedReport.description}</div>
                        </div>
                      </div>
                      <div className="form-check form-switch m-0 flex-shrink-0">
                        <input
                          className="form-check-input"
                          type="checkbox"
                          id={`toggle-${savedReport.id}`}
                          checked={report.enabled}
                          disabled={!isEditingThis}
                          onChange={(e) => updateReportDraft(savedReport.id, { enabled: e.target.checked })}
                          style={{ cursor: isEditingThis ? 'pointer' : 'not-allowed' }}
                          title={isEditingThis ? 'Enable or disable daily email' : 'Click Edit Report to change'}
                        />
                      </div>
                    </div>

                    <div className="card-body">
                      <div className="row g-2 mb-3">
                        <div className={isAging ? 'col-sm-4' : 'col-sm-5'}>
                          <label className="form-label small fw-semibold text-secondary mb-1 d-flex align-items-center gap-1">
                            <Clock size={13} /> Daily Send Time
                          </label>
                          <input
                            type="time"
                            className="form-control form-control-sm"
                            value={report.sendTime}
                            disabled={!isEditingThis}
                            onChange={(e) => updateReportDraft(savedReport.id, { sendTime: e.target.value })}
                          />
                        </div>
                        {isAging && (
                          <div className="col-sm-3">
                            <label className="form-label small fw-semibold text-secondary mb-1">
                              Birth Aging &gt; Days
                            </label>
                            <input
                              type="number"
                              min={1}
                              className="form-control form-control-sm"
                              value={report.thresholdDays ?? 300}
                              disabled={!isEditingThis}
                              onChange={(e) =>
                                updateReportDraft(savedReport.id, {
                                  thresholdDays: Math.max(1, parseInt(e.target.value, 10) || 300),
                                })
                              }
                            />
                          </div>
                        )}
                        <div className={isAging ? 'col-sm-5' : 'col-sm-7'}>
                          <label className="form-label small fw-semibold text-secondary mb-1">
                            Email Subject (date auto-appended)
                          </label>
                          <input
                            type="text"
                            className="form-control form-control-sm"
                            value={report.subject}
                            disabled={!isEditingThis}
                            onChange={(e) => updateReportDraft(savedReport.id, { subject: e.target.value })}
                          />
                        </div>
                      </div>

                      <EmailChipInput
                        label="To Recipients"
                        values={report.to}
                        disabled={!isEditingThis}
                        placeholder="e.g. user1@jabil.com, team@jabil.com"
                        onChange={(next) => updateReportDraft(savedReport.id, { to: next })}
                      />

                      <EmailChipInput
                        label="CC Recipients"
                        values={report.cc}
                        disabled={!isEditingThis}
                        placeholder="e.g. manager@jabil.com"
                        onChange={(next) => updateReportDraft(savedReport.id, { cc: next })}
                      />

                      {/* Status Strip */}
                      <div
                        className="rounded p-2 px-3 small d-flex flex-wrap align-items-center justify-content-between gap-2"
                        style={{ backgroundColor: '#f8fafc', border: '1px solid #e2e8f0' }}
                      >
                        <div>
                          <span className="text-muted">Schedule: </span>
                          {live?.active ? (
                            <span className="fw-semibold text-success">
                              Daily at {live.sendTime}
                            </span>
                          ) : (
                            <span className="fw-semibold text-secondary">Inactive</span>
                          )}
                        </div>
                        {live?.active && savedConfig.enabled && (
                          <div className="d-inline-flex align-items-center gap-1 fw-semibold text-primary">
                            <Timer size={13} />
                            <span>Next in {getNextRunCountdown(live.sendTime, nowMs) || '--:--:--'}</span>
                          </div>
                        )}
                        <div>
                          <span className="text-muted">Last run: </span>
                          <span className="fw-medium">{formatLastRun(savedReport.lastRunAt)}</span>
                          {savedReport.lastStatus === 'SUCCESS' && (
                            <span className="badge bg-success-subtle text-success ms-2">
                              SUCCESS ({savedReport.lastRowCount} serials)
                            </span>
                          )}
                          {savedReport.lastStatus === 'FAILED' && (
                            <span className="badge bg-danger-subtle text-danger ms-2">FAILED</span>
                          )}
                        </div>
                        {savedReport.lastError && (
                          <div className="w-100 text-danger mt-1" style={{ fontSize: '11.5px' }}>
                            Last error: {savedReport.lastError}
                          </div>
                        )}
                      </div>

                      {sendingId === savedReport.id && (
                        <div
                          className="mt-2 rounded px-3 py-2 small d-flex align-items-center gap-2 fw-medium"
                          style={{
                            backgroundColor: '#eff6ff',
                            border: '1px solid #bfdbfe',
                            color: '#1d4ed8',
                          }}
                        >
                          <Loader2 size={15} className="spin flex-shrink-0" />
                          <span>
                            Generating Excel report &amp; sending email to {savedReport.to.length} recipient(s)… Please wait.
                          </span>
                        </div>
                      )}
                    </div>

                    <div className="card-footer bg-white border-top py-2 d-flex flex-wrap align-items-center justify-content-between gap-2">
                      <div className="d-flex align-items-center gap-2">
                        {!isEditingThis ? (
                          <button
                            type="button"
                            className="btn btn-outline-primary btn-sm d-inline-flex align-items-center gap-1"
                            onClick={() => handleEditReport(savedReport)}
                            disabled={sendingId === savedReport.id}
                          >
                            <Pencil size={13} /> Edit Report
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              className="btn btn-outline-secondary btn-sm d-inline-flex align-items-center gap-1"
                              onClick={() => handleCancelReport(savedReport.id)}
                              disabled={isSavingThis}
                            >
                              <X size={13} /> Cancel
                            </button>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm d-inline-flex align-items-center gap-1 px-3"
                              onClick={() => handleSaveReport(savedReport.id)}
                              disabled={isSavingThis}
                            >
                              <Save size={13} /> {isSavingThis ? 'Saving...' : 'Save Report'}
                            </button>
                          </>
                        )}
                      </div>

                      <div className="d-flex align-items-center gap-2">
                        <button
                          type="button"
                          className="btn btn-outline-secondary btn-sm d-inline-flex align-items-center gap-1"
                          onClick={() => handlePreview(savedReport.id)}
                          disabled={previewingId === savedReport.id || sendingId === savedReport.id}
                        >
                          {previewingId === savedReport.id ? (
                            <Loader2 size={14} className="spin" />
                          ) : (
                            <Eye size={14} />
                          )}
                          {previewingId === savedReport.id ? 'Loading...' : 'Preview Email'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-success btn-sm d-inline-flex align-items-center gap-1"
                          onClick={() => handleSendNow(savedReport)}
                          disabled={sendingId === savedReport.id || isEditingThis}
                          title={isEditingThis ? 'Save or cancel report edits before sending' : 'Send report email now'}
                        >
                          {sendingId === savedReport.id ? (
                            <Loader2 size={14} className="spin" />
                          ) : (
                            <Send size={14} />
                          )}
                          {sendingId === savedReport.id ? 'Sending...' : 'Send Now'}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* Email Preview Modal */}
      {previewData && (
        <div
          className="modal d-block"
          tabIndex={-1}
          style={{ backgroundColor: 'rgba(15, 23, 42, 0.5)' }}
          onClick={() => setPreviewData(null)}
        >
          <div
            className="modal-dialog modal-xl modal-dialog-scrollable"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-content border-0 shadow-lg">
              <div className="modal-header py-2 px-3 bg-light">
                <div>
                  <h6 className="modal-title fw-bold mb-0">Email Preview: {previewData.subject}</h6>
                  <div className="small text-muted">
                    Attachment: <strong>{previewData.fileName}</strong> &middot;{' '}
                    <strong>{previewData.rowCount}</strong> AVAILABLE serial number(s) across{' '}
                    <strong>{previewData.summaryGroupCount}</strong> group(s)
                  </div>
                </div>
                <button
                  type="button"
                  className="btn-close"
                  onClick={() => setPreviewData(null)}
                  aria-label="Close"
                />
              </div>
              <div className="modal-body p-3 bg-white">
                <div
                  className="border rounded p-3 overflow-auto"
                  style={{ maxHeight: '65vh' }}
                  dangerouslySetInnerHTML={{ __html: previewData.html }}
                />
              </div>
              <div className="modal-footer py-2 px-3">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => setPreviewData(null)}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <style jsx>{`
        .spin {
          animation: spin 1s linear infinite;
        }
        @keyframes spin {
          from {
            transform: rotate(0deg);
          }
          to {
            transform: rotate(360deg);
          }
        }
      `}</style>
    </div>
  );
}
