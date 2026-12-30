'use client';

import React, { useState, useEffect } from 'react';
import { Modal } from '@/components/shared/Modal';
import { apiPost } from '@/lib/api';
import { User, CreateUserPayload, AccessType } from '@/types';
import {
  PackagePlus,
  PackageMinus,
  Layers,
  ShieldCheck,
  Eye,
  EyeOff,
  CheckCircle2,
  Circle,
  KeyRound,
  UserCheck,
  AlertCircle,
  Loader2,
} from 'lucide-react';

interface AddUserModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
  userToEdit?: User | null;
}

export const AddUserModal: React.FC<AddUserModalProps> = ({
  isOpen,
  onClose,
  onSuccess,
  userToEdit,
}) => {
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [userId, setUserId] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [role, setRole] = useState<'ADMIN' | 'USER'>('USER');
  const [accessType, setAccessType] = useState<AccessType>('BOTH');
  const [isActive, setIsActive] = useState<boolean>(true);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');

  const isEdit = !!userToEdit;

  useEffect(() => {
    if (isOpen) {
      if (userToEdit) {
        setFirstName(userToEdit.first_name || '');
        setLastName(userToEdit.last_name || '');
        setUserId(userToEdit.user_id || '');
        setEmail(userToEdit.email || '');
        setPassword('');
        setConfirmPassword('');
        setRole(userToEdit.role || 'USER');
        setAccessType(userToEdit.role === 'ADMIN' ? 'BOTH' : userToEdit.access_type || 'BOTH');
        setIsActive(userToEdit.is_active !== false);
      } else {
        setFirstName('');
        setLastName('');
        setUserId('');
        setEmail('');
        setPassword('');
        setConfirmPassword('');
        setRole('USER');
        setAccessType('BOTH');
        setIsActive(true);
      }
      setShowPassword(false);
      setShowConfirm(false);
      setErrorMsg('');
    }
  }, [isOpen, userToEdit]);

  const hasMinLen = password.length >= 8;
  const hasLetter = /[A-Za-z]/.test(password);
  const hasNumber = /[0-9]/.test(password);
  const showPasswordRules = !isEdit || password.length > 0 || confirmPassword.length > 0;
  const passwordsMatch = password.length > 0 && confirmPassword === password;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg('');

    const trimmedFirst = firstName.trim();
    const trimmedLast = lastName.trim();
    const trimmedUserId = userId.trim();
    const trimmedEmail = email.trim() ? email.trim() : undefined;

    if (!trimmedFirst || !trimmedUserId) {
      setErrorMsg('First Name and User ID are required.');
      return;
    }

    if (!isEdit || password.length > 0) {
      if (!password) {
        setErrorMsg('Password is required for new users.');
        return;
      }
      if (!hasMinLen || !hasLetter || !hasNumber) {
        setErrorMsg('Password must be at least 8 characters and include a letter and a number.');
        return;
      }
      if (password !== confirmPassword) {
        setErrorMsg('Password and Confirm Password do not match.');
        return;
      }
    }

    const effectiveAccess: AccessType = role === 'ADMIN' ? 'BOTH' : accessType;

    try {
      setLoading(true);

      if (isEdit && userToEdit) {
        await apiPost(`/user/update/${userToEdit.id}`, {
          first_name: trimmedFirst,
          last_name: trimmedLast,
          user_id: trimmedUserId,
          email: trimmedEmail,
          role,
          access_type: effectiveAccess,
          is_active: isActive,
        });

        if (password) {
          await apiPost('/user/change-password', {
            id: userToEdit.id,
            password,
          });
        }
      } else {
        const payload: CreateUserPayload = {
          first_name: trimmedFirst,
          last_name: trimmedLast,
          user_id: trimmedUserId,
          email: trimmedEmail,
          password,
          role,
          access_type: effectiveAccess,
          is_active: isActive,
        };
        await apiPost('/user/create', payload);
      }

      onSuccess();
      onClose();
    } catch (err: any) {
      setErrorMsg(err.message || 'Error saving user details.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={isEdit ? `Edit User — ${userToEdit?.user_id || ''}` : 'Create New User'}
      maxWidth="600px"
    >
      <form onSubmit={handleSubmit} className="user-form">
        <style jsx>{`
          .user-form {
            display: flex;
            flex-direction: column;
            gap: 1rem;
          }

          .section-box {
            background: #f8fafc;
            border: 1px solid #e2e8f0;
            border-radius: 11px;
            padding: 0.9rem 1rem;
            display: flex;
            flex-direction: column;
            gap: 0.75rem;
          }

          .section-heading {
            font-size: 11px;
            font-weight: 800;
            text-transform: uppercase;
            letter-spacing: 0.6px;
            color: #475569;
            display: flex;
            align-items: center;
            gap: 6px;
            margin: 0;
          }

          .grid-2 {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 0.85rem;
          }

          @media (max-width: 520px) {
            .grid-2 {
              grid-template-columns: 1fr;
              gap: 0.7rem;
            }
            .access-grid {
              grid-template-columns: 1fr !important;
            }
          }

          .error-box {
            background-color: #fef2f2;
            border: 1px solid #fecaca;
            color: #991b1b;
            padding: 0.65rem 0.9rem;
            border-radius: 9px;
            font-size: 0.83rem;
            display: flex;
            align-items: center;
            gap: 8px;
          }

          .access-grid {
            display: grid;
            grid-template-columns: repeat(2, minmax(0, 1fr));
            gap: 8px;
          }

          .access-card {
            border: 1.5px solid #e2e8f0;
            background: #ffffff;
            border-radius: 10px;
            padding: 9px 11px;
            cursor: pointer;
            transition: all 0.15s ease;
            text-align: left;
            display: flex;
            flex-direction: column;
            gap: 3px;
          }

          .access-card:hover {
            border-color: #cbd5e1;
            background: #f8fafc;
          }

          .access-card.selected {
            border-color: #2563eb;
            background: #eff6ff;
            box-shadow: 0 0 0 2px rgba(37, 99, 235, 0.14);
          }

          .access-card-title {
            font-size: 12.5px;
            font-weight: 700;
            color: #0f172a;
            display: flex;
            align-items: center;
            gap: 6px;
          }

          .access-card.selected .access-card-title {
            color: #1d4ed8;
          }

          .access-card-sub {
            font-size: 11px;
            color: #64748b;
            line-height: 1.25;
          }

          .admin-access-note {
            background: #eff6ff;
            border: 1px solid #bfdbfe;
            color: #1e40af;
            border-radius: 9px;
            padding: 8px 11px;
            font-size: 12px;
            font-weight: 600;
            display: flex;
            align-items: center;
            gap: 8px;
          }

          .status-toggle-row {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 8px;
          }

          .status-btn {
            padding: 7px;
            border-radius: 8px;
            font-size: 12.5px;
            font-weight: 700;
            border: 1.5px solid #e2e8f0;
            background: #ffffff;
            color: #64748b;
            cursor: pointer;
            transition: all 0.15s ease;
          }

          .status-btn.active-on {
            background: #f0fdf4;
            border-color: #22c55e;
            color: #15803d;
            box-shadow: 0 0 0 2px rgba(34, 197, 94, 0.15);
          }

          .status-btn.active-off {
            background: #fef2f2;
            border-color: #ef4444;
            color: #b91c1c;
            box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.15);
          }

          .pwd-rules {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 4px 12px;
            font-size: 11.5px;
            padding: 6px 10px;
            background: #ffffff;
            border: 1px solid #e2e8f0;
            border-radius: 8px;
          }

          .pwd-rule {
            display: flex;
            align-items: center;
            gap: 5px;
          }

          .footer-actions {
            display: flex;
            justify-content: flex-end;
            gap: 10px;
            margin-top: 0.25rem;
          }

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

        {errorMsg && (
          <div className="error-box">
            <AlertCircle size={16} className="flex-shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {/* Section 1: User Identity */}
        <div className="section-box">
          <div className="section-heading">
            <UserCheck size={13} className="text-primary" />
            <span>Identity &amp; Role</span>
          </div>

          <div className="grid-2">
            <div>
              <label className="form-label small fw-semibold mb-1">First Name *</label>
              <input
                type="text"
                className="form-control form-control-sm"
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
                placeholder="e.g. Rajesh"
                required
              />
            </div>
            <div>
              <label className="form-label small fw-semibold mb-1">Last Name</label>
              <input
                type="text"
                className="form-control form-control-sm"
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
                placeholder="e.g. Kumar"
              />
            </div>
          </div>

          <div className="grid-2">
            <div>
              <label className="form-label small fw-semibold mb-1">User ID *</label>
              <input
                type="text"
                className="form-control form-control-sm"
                value={userId}
                onChange={(e) => setUserId(e.target.value)}
                placeholder="e.g. emp1024"
                required
              />
            </div>
            <div>
              <label className="form-label small fw-semibold mb-1">Role</label>
              <select
                className="form-select form-select-sm"
                value={role}
                onChange={(e) => {
                  const nextRole = e.target.value as 'ADMIN' | 'USER';
                  setRole(nextRole);
                  if (nextRole === 'ADMIN') setAccessType('BOTH');
                }}
              >
                <option value="USER">USER (Operator)</option>
                <option value="ADMIN">ADMIN</option>
              </select>
            </div>
          </div>

          <div>
            <label className="form-label small fw-semibold mb-1">Email Address (Optional)</label>
            <input
              type="email"
              className="form-control form-control-sm"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="e.g. user@jabil.com"
            />
          </div>
        </div>

        {/* Section 2: Operation Access */}
        <div className="section-box">
          <div className="section-heading">
            <ShieldCheck size={13} className="text-primary" />
            <span>Operation Access</span>
          </div>
          {role === 'ADMIN' ? (
            <div className="admin-access-note">
              <ShieldCheck size={16} />
              <span>Administrators automatically have full PUT &amp; PICK access.</span>
            </div>
          ) : (
            <div className="access-grid">
              {[
                {
                  key: 'PUT_ONLY' as const,
                  title: 'PUT Only',
                  sub: 'Scan & load bins into Kardex',
                  icon: <PackagePlus size={14} />,
                },
                {
                  key: 'PICK_ONLY' as const,
                  title: 'PICK Only',
                  sub: 'Scan & pick parts from Kardex',
                  icon: <PackageMinus size={14} />,
                },
                {
                  key: 'BOTH' as const,
                  title: 'PUT & PICK',
                  sub: 'Full PUT and PICK operations',
                  icon: <Layers size={14} />,
                },
                {
                  key: 'VIEW_ONLY' as const,
                  title: 'View Only',
                  sub: 'Read-only access (No PUT or PICK)',
                  icon: <Eye size={14} />,
                },
              ].map((opt) => (
                <button
                  key={opt.key}
                  type="button"
                  className={`access-card ${accessType === opt.key ? 'selected' : ''}`}
                  onClick={() => setAccessType(opt.key)}
                >
                  <div className="access-card-title">
                    {opt.icon}
                    <span>{opt.title}</span>
                  </div>
                  <div className="access-card-sub">{opt.sub}</div>
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Section 3: Password (Admin requires no old password) */}
        <div className="section-box">
          <div className="section-heading d-flex justify-content-between align-items-center w-100">
            <span className="d-inline-flex align-items-center gap-1">
              <KeyRound size={13} className="text-primary" />
              {isEdit ? 'Reset Password (Optional)' : 'Account Password *'}
            </span>
            {isEdit && (
              <span className="text-primary fw-semibold" style={{ textTransform: 'none', letterSpacing: 0, fontSize: '10.5px' }}>
                Admin: no old password required
              </span>
            )}
          </div>

          <div className="grid-2">
            <div>
              <label className="form-label small fw-semibold mb-1">
                {isEdit ? 'New Password' : 'Password *'}
              </label>
              <div className="input-group input-group-sm">
                <input
                  type={showPassword ? 'text' : 'password'}
                  className="form-control"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder={isEdit ? 'Leave blank to keep unchanged' : 'Min 8 chars, letter + number'}
                  autoComplete="new-password"
                  required={!isEdit}
                />
                <button
                  type="button"
                  className="btn btn-outline-secondary"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label="Toggle password visibility"
                >
                  {showPassword ? <EyeOff size={14} /> : <Eye size={14} />}
                </button>
              </div>
            </div>
            <div>
              <label className="form-label small fw-semibold mb-1">
                {isEdit ? 'Confirm New Password' : 'Confirm Password *'}
              </label>
              <div className="input-group input-group-sm">
                <input
                  type={showConfirm ? 'text' : 'password'}
                  className="form-control"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter password"
                  autoComplete="new-password"
                  required={!isEdit || password.length > 0}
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
          </div>

          {showPasswordRules && (
            <div className="pwd-rules">
              {[
                { ok: hasMinLen, text: 'At least 8 characters' },
                { ok: hasLetter, text: 'Contains a letter (A-Z)' },
                { ok: hasNumber, text: 'Contains a number (0-9)' },
                { ok: passwordsMatch, text: 'Passwords match' },
              ].map((rule) => (
                <div
                  key={rule.text}
                  className="pwd-rule"
                  style={{ color: rule.ok ? '#15803d' : '#64748b', fontWeight: rule.ok ? 600 : 400 }}
                >
                  {rule.ok ? <CheckCircle2 size={12} /> : <Circle size={12} />}
                  <span>{rule.text}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Section 4: Account Status */}
        <div className="section-box">
          <div className="d-flex justify-content-between align-items-center">
            <span className="section-heading">Account Status</span>
            <span
              style={{
                fontSize: '11px',
                fontWeight: 700,
                color: isActive ? '#15803d' : '#b91c1c',
                textTransform: 'uppercase',
                letterSpacing: '0.4px',
              }}
            >
              {isActive ? '● Active' : '○ Inactive'}
            </span>
          </div>
          <div className="status-toggle-row">
            <button
              type="button"
              className={`status-btn ${isActive ? 'active-on' : ''}`}
              onClick={() => setIsActive(true)}
            >
              Active
            </button>
            <button
              type="button"
              className={`status-btn ${!isActive ? 'active-off' : ''}`}
              onClick={() => setIsActive(false)}
            >
              Inactive
            </button>
          </div>
          <div style={{ fontSize: '11px', color: '#64748b' }}>
            {isActive
              ? 'Active users can sign in and perform operations. Active users cannot be deleted.'
              : 'Inactive users cannot sign in. Only inactive user accounts can be permanently deleted.'}
          </div>
        </div>

        <div className="footer-actions">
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
            className="btn btn-primary btn-sm px-4 d-inline-flex align-items-center gap-1 fw-semibold"
            disabled={loading}
          >
            {loading && <Loader2 size={14} className="spin" />}
            {loading ? 'Saving...' : isEdit ? 'Update User' : 'Create User'}
          </button>
        </div>
      </form>
    </Modal>
  );
};
