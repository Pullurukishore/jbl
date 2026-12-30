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
  const [saving, setSaving] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [testingSmtp, setTestingSmtp] = useState(false);
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [previewingId, setPreviewingId] = useState<string | null>(null);

  const [config, setConfig] = useState<EmailSchedulerConfig | null>(null);
  const [savedConfig, setSavedConfig] = useState<EmailSchedulerConfig | null>(null);
  const [activeSchedules, setActiveSchedules] = useState<Record<string, ActiveScheduleInfo>>({});
  const [showSmtpPanel, setShowSmtpPanel] = useState(false);
  const [banner, setBanner] = useState<{ type: 'success' | 'danger' | 'info'; text: string } | null>(null);
  const [previewData, setPreviewData] = useState<PreviewData | null>(null);

  useEffect(() => {
    if (!authLoading && !isAdmin) {
      router.replace('/app/dashboard');
    }
  }, [authLoading, isAdmin, router]);

  const loadConfig = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{
        success: boolean;
        config: EmailSchedulerConfig;
        activeSchedules: Record<string, ActiveScheduleInfo>;
      }>('/email-scheduler/config');
      setConfig(res.config);
      setSavedConfig(res.config);
      setActiveSchedules(res.activeSchedules || {});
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

  const updateReport = (reportId: string, patch: Partial<ScheduledReportConfig>) => {
    setConfig((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        reports: prev.reports.map((r) => (r.id === reportId ? { ...r, ...patch } : r)),
      };
    });
  };

  const handleSave = async () => {
    if (!config) return;
    setSaving(true);
    setBanner(null);
    try {
      const res = await apiFetch<{
        success: boolean;
        message: string;
        config: EmailSchedulerConfig;
        activeSchedules: Record<string, ActiveScheduleInfo>;
      }>('/email-scheduler/config', {
        method: 'PUT',
        body: JSON.stringify(config),
      });
      setConfig(res.config);
      setSavedConfig(res.config);
      setActiveSchedules(res.activeSchedules || {});
      setIsEditing(false);
      setBanner({ type: 'success', text: res.message || 'Settings saved and schedules reloaded.' });
    } catch (err) {
      setBanner({
        type: 'danger',
        text: err instanceof Error ? err.message : 'Failed to save settings.',
      });
    } finally {
      setSaving(false);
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
    const confirmed = window.confirm(
      `Send "${report.name}" now to:\nTo: ${report.to.join(', ')}${report.cc.length ? `\nCC: ${report.cc.join(', ')}` : ''}\n\nNote: Save any unsaved changes before sending.`
    );
    if (!confirmed) return;

    setSendingId(report.id);
    setBanner(null);
    try {
      const res = await apiFetch<{
        success: boolean;
        message: string;
        config: EmailSchedulerConfig;
      }>(`/email-scheduler/send/${report.id}`, { method: 'POST' });
      if (res.config) {
        setConfig(res.config);
        setSavedConfig(res.config);
      }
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
            disabled={testingSmtp || isEditing}
          >
            <RefreshCw size={14} className={testingSmtp ? 'spin' : ''} />
            {testingSmtp ? 'Testing...' : 'Test SMTP'}
          </button>
          {!isEditing ? (
            <button
              type="button"
              className="btn btn-primary btn-sm d-inline-flex align-items-center gap-1 px-3"
              onClick={() => {
                setBanner(null);
                setIsEditing(true);
              }}
              disabled={!config}
            >
              <Pencil size={14} />
              Edit Settings
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-outline-secondary btn-sm d-inline-flex align-items-center gap-1 px-3"
                onClick={() => {
                  if (savedConfig) setConfig(JSON.parse(JSON.stringify(savedConfig)));
                  setIsEditing(false);
                  setBanner(null);
                }}
                disabled={saving}
              >
                <X size={14} />
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-success btn-sm d-inline-flex align-items-center gap-1 px-3"
                onClick={handleSave}
                disabled={saving || !config}
              >
                <Save size={14} />
                {saving ? 'Saving...' : 'Save Changes'}
              </button>
            </>
          )}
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

      {loading || !config ? (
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
                    checked={config.enabled}
                    disabled={!isEditing}
                    onChange={(e) => setConfig({ ...config, enabled: e.target.checked })}
                    style={{ width: '2.75rem', height: '1.4rem', cursor: isEditing ? 'pointer' : 'not-allowed' }}
                  />
                </div>
                <div>
                  <label htmlFor="masterEmailToggle" className="fw-bold text-dark mb-0" style={{ cursor: 'pointer' }}>
                    Automated Daily Email Scheduler: {config.enabled ? 'ENABLED' : 'PAUSED'}
                  </label>
                  <div className="small text-muted">
                    SMTP Relay: <strong>{config.smtp.host}:{config.smtp.port}</strong> &middot; From:{' '}
                    <strong>
                      {config.from.name} &lt;{config.from.address}&gt;
                    </strong>{' '}
                    &middot; Timezone: <strong>{config.timezone}</strong>
                  </div>
                </div>
              </div>
              <div className="d-flex align-items-center gap-2">
                {!isEditing ? (
                  <span className="badge bg-light text-secondary border d-inline-flex align-items-center gap-1 px-2 py-1">
                    <Lock size={12} /> Read-Only
                  </span>
                ) : (
                  <span className="badge bg-warning-subtle text-warning-emphasis border border-warning-subtle d-inline-flex align-items-center gap-1 px-2 py-1">
                    <Pencil size={12} /> Editing Mode
                  </span>
                )}
                <span
                  className={`badge d-inline-flex align-items-center gap-1 px-2 py-1 ${
                    config.enabled ? 'bg-success-subtle text-success border border-success-subtle' : 'bg-secondary-subtle text-secondary'
                  }`}
                >
                  <ShieldCheck size={13} />
                  {Object.keys(activeSchedules).length} Active Cron Job(s)
                </span>
              </div>
            </div>
          </div>

          {/* Collapsible SMTP Relay Settings */}
          {showSmtpPanel && (
            <div className="card border-0 shadow-sm mb-3">
              <div className="card-header bg-white border-bottom py-2 d-flex align-items-center gap-2 fw-bold small text-dark">
                <Server size={15} className="text-primary" />
                SMTP Relay Configuration (Unauthenticated Internal Relay)
              </div>
              <div className="card-body">
                <fieldset disabled={!isEditing} className="border-0 p-0 m-0">
                <div className="row g-3">
                  <div className="col-md-4">
                    <label className="form-label small fw-semibold mb-1">SMTP Host</label>
                    <input
                      type="text"
                      className="form-control form-control-sm"
                      value={config.smtp.host}
                      onChange={(e) =>
                        setConfig({ ...config, smtp: { ...config.smtp, host: e.target.value } })
                      }
                    />
                  </div>
                  <div className="col-md-2">
                    <label className="form-label small fw-semibold mb-1">Port</label>
                    <input
                      type="number"
                      className="form-control form-control-sm"
                      value={config.smtp.port}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          smtp: { ...config.smtp, port: parseInt(e.target.value, 10) || 25 },
                        })
                      }
                    />
                  </div>
                  <div className="col-md-3">
                    <label className="form-label small fw-semibold mb-1">From Display Name</label>
                    <input
                      type="text"
                      className="form-control form-control-sm"
                      value={config.from.name}
                      onChange={(e) =>
                        setConfig({ ...config, from: { ...config.from, name: e.target.value } })
                      }
                    />
                  </div>
                  <div className="col-md-3">
                    <label className="form-label small fw-semibold mb-1">From Email Address</label>
                    <input
                      type="email"
                      className="form-control form-control-sm"
                      value={config.from.address}
                      onChange={(e) =>
                        setConfig({ ...config, from: { ...config.from, address: e.target.value } })
                      }
                    />
                  </div>
                  <div className="col-md-3">
                    <label className="form-label small fw-semibold mb-1">SMTP User (Optional)</label>
                    <input
                      type="text"
                      className="form-control form-control-sm"
                      placeholder="Not required for Jabil relay"
                      value={config.smtp.user}
                      onChange={(e) =>
                        setConfig({ ...config, smtp: { ...config.smtp, user: e.target.value } })
                      }
                    />
                  </div>
                  <div className="col-md-3">
                    <label className="form-label small fw-semibold mb-1">SMTP Password (Optional)</label>
                    <input
                      type="password"
                      className="form-control form-control-sm"
                      placeholder="Not required for Jabil relay"
                      value={config.smtp.pass}
                      onChange={(e) =>
                        setConfig({ ...config, smtp: { ...config.smtp, pass: e.target.value } })
                      }
                    />
                  </div>
                  <div className="col-md-3">
                    <label className="form-label small fw-semibold mb-1">Timezone</label>
                    <input
                      type="text"
                      className="form-control form-control-sm"
                      value={config.timezone}
                      onChange={(e) => setConfig({ ...config, timezone: e.target.value })}
                    />
                  </div>
                  <div className="col-md-3 d-flex align-items-end gap-3 pb-1">
                    <div className="form-check">
                      <input
                        className="form-check-input"
                        type="checkbox"
                        id="smtpSecureCheck"
                        checked={config.smtp.secure}
                        onChange={(e) =>
                          setConfig({ ...config, smtp: { ...config.smtp, secure: e.target.checked } })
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

          {/* Two Daily Report Cards */}
          <div className="row g-3">
            {config.reports.map((report, idx) => {
              const live = activeSchedules[report.id];
              const isAging = report.id === 'aging_300_plus';
              return (
                <div className="col-lg-6" key={report.id}>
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
                            <h6 className="fw-bold mb-0 text-dark">{report.name}</h6>
                          </div>
                          <div className="small text-muted mt-1">{report.description}</div>
                        </div>
                      </div>
                      <div className="form-check form-switch m-0 flex-shrink-0">
                        <input
                          className="form-check-input"
                          type="checkbox"
                          id={`toggle-${report.id}`}
                          checked={report.enabled}
                          disabled={!isEditing}
                          onChange={(e) => updateReport(report.id, { enabled: e.target.checked })}
                          style={{ cursor: isEditing ? 'pointer' : 'not-allowed' }}
                          title="Enable or disable daily email"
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
                            disabled={!isEditing}
                            onChange={(e) => updateReport(report.id, { sendTime: e.target.value })}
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
                              disabled={!isEditing}
                              onChange={(e) =>
                                updateReport(report.id, {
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
                            disabled={!isEditing}
                            onChange={(e) => updateReport(report.id, { subject: e.target.value })}
                          />
                        </div>
                      </div>

                      <EmailChipInput
                        label="To Recipients"
                        values={report.to}
                        disabled={!isEditing}
                        placeholder="e.g. user1@jabil.com, team@jabil.com"
                        onChange={(next) => updateReport(report.id, { to: next })}
                      />

                      <EmailChipInput
                        label="CC Recipients"
                        values={report.cc}
                        disabled={!isEditing}
                        placeholder="e.g. manager@jabil.com"
                        onChange={(next) => updateReport(report.id, { cc: next })}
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
                              Daily at {live.sendTime} ({live.timezone})
                            </span>
                          ) : (
                            <span className="fw-semibold text-secondary">Inactive</span>
                          )}
                        </div>
                        <div>
                          <span className="text-muted">Last run: </span>
                          <span className="fw-medium">{formatLastRun(report.lastRunAt)}</span>
                          {report.lastStatus === 'SUCCESS' && (
                            <span className="badge bg-success-subtle text-success ms-2">
                              SUCCESS ({report.lastRowCount} serials)
                            </span>
                          )}
                          {report.lastStatus === 'FAILED' && (
                            <span className="badge bg-danger-subtle text-danger ms-2">FAILED</span>
                          )}
                        </div>
                        {report.lastError && (
                          <div className="w-100 text-danger mt-1" style={{ fontSize: '11.5px' }}>
                            Last error: {report.lastError}
                          </div>
                        )}
                      </div>
                    </div>

                    <div className="card-footer bg-white border-top py-2 d-flex align-items-center justify-content-end gap-2">
                      <button
                        type="button"
                        className="btn btn-outline-secondary btn-sm d-inline-flex align-items-center gap-1"
                        onClick={() => handlePreview(report.id)}
                        disabled={previewingId === report.id}
                      >
                        <Eye size={14} />
                        {previewingId === report.id ? 'Loading...' : 'Preview Email'}
                      </button>
                      <button
                        type="button"
                        className="btn btn-success btn-sm d-inline-flex align-items-center gap-1"
                        onClick={() => handleSendNow(report)}
                        disabled={sendingId === report.id || isEditing}
                        title={isEditing ? 'Save or cancel your edits before sending' : 'Send report email now'}
                      >
                        <Send size={14} />
                        {sendingId === report.id ? 'Sending...' : 'Send Now'}
                      </button>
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
