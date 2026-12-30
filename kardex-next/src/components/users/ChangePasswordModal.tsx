'use client';

import React, { useEffect, useState } from 'react';
import { Modal } from '@/components/shared/Modal';
import { apiPost } from '@/lib/api';
import { useAuth } from '@/context/AuthContext';
import {
  KeyRound,
  Eye,
  EyeOff,
  CheckCircle2,
  Circle,
  ShieldCheck,
  Loader2,
  AlertCircle,
} from 'lucide-react';

interface ChangePasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const ChangePasswordModal: React.FC<ChangePasswordModalProps> = ({ isOpen, onClose }) => {
  const { isAdmin, logout } = useAuth();

  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showOld, setShowOld] = useState(false);
  const [showNew, setShowNew] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);

  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [successMsg, setSuccessMsg] = useState('');

  useEffect(() => {
    if (isOpen) {
      setOldPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setShowOld(false);
      setShowNew(false);
      setShowConfirm(false);
      setErrorMsg('');
      setSuccessMsg('');
    }
  }, [isOpen]);

  const hasMinLen = newPassword.length >= 8;
  const hasLetter = /[A-Za-z]/.test(newPassword);
  const hasNumber = /[0-9]/.test(newPassword);
  const passwordsMatch = confirmPassword.length > 0 && newPassword === confirmPassword;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');
    setSuccessMsg('');

    if (!isAdmin && !oldPassword) {
      setErrorMsg('Please enter your current password.');
      return;
    }
    if (!hasMinLen || !hasLetter || !hasNumber) {
      setErrorMsg('New password must be at least 8 characters and include a letter and a number.');
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorMsg('New password and confirm password do not match.');
      return;
    }

    try {
      setLoading(true);
      const res = await apiPost<{ success: boolean; message: string }>(
        '/user/change-own-password',
        {
          old_password: isAdmin ? undefined : oldPassword,
          new_password: newPassword,
          confirm_password: confirmPassword,
        }
      );
      setSuccessMsg(res.message || 'Password updated successfully. Redirecting to sign in...');
      setTimeout(() => {
        onClose();
        logout();
      }, 1500);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to change password.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} title="Change Password" maxWidth="440px">
      <form onSubmit={handleSubmit} className="d-flex flex-column gap-3">
        {isAdmin ? (
          <div
            className="d-flex align-items-center gap-2 rounded px-3 py-2 small fw-medium"
            style={{ background: '#eff6ff', border: '1px solid #bfdbfe', color: '#1e40af' }}
          >
            <ShieldCheck size={16} className="flex-shrink-0" />
            <span>Admin account: current password is not required.</span>
          </div>
        ) : (
          <div
            className="d-flex align-items-center gap-2 rounded px-3 py-2 small"
            style={{ background: '#f8fafc', border: '1px solid #e2e8f0', color: '#475569' }}
          >
            <KeyRound size={15} className="flex-shrink-0 text-primary" />
            <span>Enter your current password to set a new password.</span>
          </div>
        )}

        {errorMsg && (
          <div
            className="d-flex align-items-center gap-2 rounded px-3 py-2 small"
            style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b' }}
          >
            <AlertCircle size={15} className="flex-shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {successMsg && (
          <div
            className="d-flex align-items-center gap-2 rounded px-3 py-2 small fw-medium"
            style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', color: '#166534' }}
          >
            <CheckCircle2 size={15} className="flex-shrink-0" />
            <span>{successMsg}</span>
          </div>
        )}

        {!isAdmin && (
          <div>
            <label className="form-label small fw-semibold mb-1">Current Password *</label>
            <div className="input-group input-group-sm">
              <input
                type={showOld ? 'text' : 'password'}
                className="form-control"
                value={oldPassword}
                onChange={(e) => setOldPassword(e.target.value)}
                placeholder="Enter current password"
                autoComplete="current-password"
                required
              />
              <button
                type="button"
                className="btn btn-outline-secondary"
                onClick={() => setShowOld((v) => !v)}
                aria-label="Toggle current password visibility"
              >
                {showOld ? <EyeOff size={14} /> : <Eye size={14} />}
              </button>
            </div>
          </div>
        )}

        <div>
          <label className="form-label small fw-semibold mb-1">New Password *</label>
          <div className="input-group input-group-sm">
            <input
              type={showNew ? 'text' : 'password'}
              className="form-control"
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              placeholder="Enter new password"
              autoComplete="new-password"
              required
            />
            <button
              type="button"
              className="btn btn-outline-secondary"
              onClick={() => setShowNew((v) => !v)}
              aria-label="Toggle new password visibility"
            >
              {showNew ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>

        <div>
          <label className="form-label small fw-semibold mb-1">Confirm New Password *</label>
          <div className="input-group input-group-sm">
            <input
              type={showConfirm ? 'text' : 'password'}
              className="form-control"
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              placeholder="Re-enter new password"
              autoComplete="new-password"
              required
            />
            <button
              type="button"
              className="btn btn-outline-secondary"
              onClick={() => setShowConfirm((v) => !v)}
              aria-label="Toggle confirm password visibility"
            >
              {showConfirm ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
        </div>

        {/* Live password requirements */}
        <div
          className="rounded p-2 px-3 d-flex flex-column gap-1"
          style={{ background: '#f8fafc', border: '1px solid #e2e8f0', fontSize: '11.5px' }}
        >
          {[
            { ok: hasMinLen, text: 'At least 8 characters' },
            { ok: hasLetter, text: 'Contains at least one letter (A-Z)' },
            { ok: hasNumber, text: 'Contains at least one number (0-9)' },
            { ok: passwordsMatch, text: 'Passwords match' },
          ].map((rule) => (
            <div
              key={rule.text}
              className="d-flex align-items-center gap-2"
              style={{ color: rule.ok ? '#15803d' : '#64748b', fontWeight: rule.ok ? 600 : 400 }}
            >
              {rule.ok ? <CheckCircle2 size={13} /> : <Circle size={13} />}
              <span>{rule.text}</span>
            </div>
          ))}
        </div>

        <div className="d-flex justify-content-end gap-2 mt-1">
          <button
            type="button"
            className="btn btn-outline-secondary btn-sm px-3"
            onClick={onClose}
            disabled={loading}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="btn btn-primary btn-sm px-3 d-inline-flex align-items-center gap-1"
            disabled={loading || Boolean(successMsg)}
          >
            {loading && <Loader2 size={14} className="spin" />}
            {loading ? 'Updating...' : 'Update Password'}
          </button>
        </div>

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
      </form>
    </Modal>
  );
};
