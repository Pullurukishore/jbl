'use client';

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { TimelineProgress } from '@/components/shared/TimelineProgress';
import { connectPostSSE, SSEConnection } from '@/lib/api';
import { PickQueueItem, CompletedPickRecord } from '@/lib/pickSession';
import { Log, LogStatus } from '@/types';
import {
  PackageMinus,
  Scan,
  RotateCcw,
  CheckCircle2,
  AlertCircle,
  Check,
  ArrowLeft,
  ArrowRight,
  Loader2,
  Clock,
  Lock,
  Zap,
} from 'lucide-react';

export type { PickQueueItem, CompletedPickRecord };

interface PickSSEPayload {
  activity?: string;
  status?: LogStatus;
  message?: string | null;
  entity_number?: string;
  pick_id?: number;
  compartment_number?: number;
  serial_number?: string;
  completed?: boolean;
  success?: boolean;
}

interface BinPickScanPanelProps {
  huId: string;
  pickableQueue: PickQueueItem[];
  allEligibleItems: PickQueueItem[];
  activeTarget: PickQueueItem | null;
  holdItems: PickQueueItem[];
  otherModelItems?: PickQueueItem[];
  completedHistory: CompletedPickRecord[];
  totalTargetCount: number;
  remainingNeededCount: number;
  selectionNotice?: string;
  onClearSelectionNotice?: () => void;
  onSelectSlot: (compartmentNumber: number | null) => void;
  onSerialPickCompleted: (item: PickQueueItem, pickId?: number | null) => void;
  onBackToPlan: () => void;
  onProcessingChange?: (processing: boolean) => void;
  otherOpenedBinSerials?: string[];
  openedBinIds?: string[];
  onSwitchToBinHuId?: (
    rawBinInput: string
  ) => { handled: boolean; message?: string };
  onFindAndPickInOtherBin?: (
    rawSerial: string,
    fromSubmit: boolean
  ) => { handled: boolean; message?: string };
  pendingAutoPick?: { serialNumber: string; nonce: number } | null;
  onConsumeAutoPick?: () => void;
  nextRemainingBinHuId?: string | null;
  totalBatchRemainingBins?: number;
  totalOpenedBins?: number;
  onSwitchToNextBin?: () => void;
}

const BIN_PICK_STEPS = [
  { key: 'FETCH_DETAILS', label: '1. Verify Serial in Bin & MES Status' },
  { key: 'CHECK_QTY', label: '2. Verify Target Unit' },
  { key: 'CHECK_STATUS', label: '3. Update MES Kanban History' },
  { key: 'PICK_COMPLETED', label: '4. Complete Pick & Clear Slot' },
];

export const BinPickScanPanel: React.FC<BinPickScanPanelProps> = ({
  huId,
  pickableQueue,
  allEligibleItems,
  activeTarget,
  holdItems,
  otherModelItems = [],
  completedHistory,
  totalTargetCount,
  remainingNeededCount,
  selectionNotice = '',
  onClearSelectionNotice,
  onSelectSlot,
  onSerialPickCompleted,
  onBackToPlan,
  onProcessingChange,
  otherOpenedBinSerials = [],
  openedBinIds = [],
  onSwitchToBinHuId,
  onFindAndPickInOtherBin,
  pendingAutoPick = null,
  onConsumeAutoPick,
  nextRemainingBinHuId = null,
  totalBatchRemainingBins = 0,
  totalOpenedBins = 1,
  onSwitchToNextBin,
}) => {
  const [scanInput, setScanInput] = useState('');
  const [validatingItem, setValidatingItem] = useState<PickQueueItem | null>(null);
  const [mismatchError, setMismatchError] = useState('');
  const [validationError, setValidationError] = useState('');
  const [isProcessing, setIsProcessing] = useState(false);
  const [logs, setLogs] = useState<Log[]>([]);
  const [lastCompleted, setLastCompleted] = useState<CompletedPickRecord | null>(null);

  const scanInputRef = useRef<HTMLInputElement>(null);
  const logsBoxRef = useRef<HTMLDivElement>(null);
  const sseRef = useRef<SSEConnection | null>(null);
  const autoScanTimerRef = useRef<NodeJS.Timeout | null>(null);
  const isProcessingRef = useRef(false);
  const processedAutoPickNonceRef = useRef<number | null>(null);
  const lastKeyTimeRef = useRef<number>(0);
  const rapidBurstCountRef = useRef<number>(0);
  const pastedScanRef = useRef<boolean>(false);

  useEffect(() => {
    isProcessingRef.current = isProcessing;
    onProcessingChange?.(isProcessing);
  }, [isProcessing, onProcessingChange]);

  useEffect(() => {
    return () => {
      sseRef.current?.close();
      sseRef.current = null;
      if (autoScanTimerRef.current) clearTimeout(autoScanTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (
      !isProcessing &&
      (remainingNeededCount > 0 || (totalOpenedBins > 1 && totalBatchRemainingBins > 0))
    ) {
      const t = setTimeout(() => scanInputRef.current?.focus(), 80);
      return () => clearTimeout(t);
    }
    return undefined;
  }, [
    activeTarget?.serial_number,
    isProcessing,
    remainingNeededCount,
    totalOpenedBins,
    totalBatchRemainingBins,
  ]);

  useEffect(() => {
    if (logsBoxRef.current) {
      logsBoxRef.current.scrollTop = logsBoxRef.current.scrollHeight;
    }
  }, [logs]);

  const handleClearScanState = () => {
    if (isProcessing) return;
    if (autoScanTimerRef.current) {
      clearTimeout(autoScanTimerRef.current);
      autoScanTimerRef.current = null;
    }
    setScanInput('');
    setValidatingItem(null);
    setMismatchError('');
    setValidationError('');
    setLogs([]);
    onClearSelectionNotice?.();
    setTimeout(() => scanInputRef.current?.focus(), 60);
  };

  // Auto-Verify & Live MES Validation in one step (within allocated targets only, any order)
  const startPickValidation = useCallback(
    (targetItem: PickQueueItem) => {
      if (isProcessingRef.current) return;
      if (autoScanTimerRef.current) {
        clearTimeout(autoScanTimerRef.current);
        autoScanTimerRef.current = null;
      }

      isProcessingRef.current = true;
      setIsProcessing(true);
      setValidatingItem(targetItem);
      setValidationError('');
      setMismatchError('');
      onClearSelectionNotice?.();
      setLogs([]);

      // Highlight the slot being validated in the layout
      if (activeTarget?.compartment_number !== targetItem.compartment_number) {
        onSelectSlot(targetItem.compartment_number);
      }

      const endpoint = `/pick/create/${encodeURIComponent(targetItem.model_number)}/1`;

      sseRef.current?.close();
      sseRef.current = connectPostSSE(
        endpoint,
        {
          serials: [targetItem.serial_number],
          huId,
          compartmentNumber: targetItem.compartment_number,
          skipFile: true,
        },
        (raw) => {
          if (!raw || typeof raw !== 'object') return;
          const data = raw as PickSSEPayload;
          if (!data.activity || !data.status) return;

          const logItem: Log = {
            id: Date.now(),
            entity_number: data.entity_number || targetItem.serial_number,
            activity: data.activity,
            title: null,
            status: data.status,
            message: data.message ?? null,
            log_date_time: new Date().toISOString(),
            logged_by: '',
            process_id: '',
            log_type: 'PICK_PROCESS',
            put_id: null,
            pick_id: data.pick_id ?? null,
            completed: data.completed,
            success: data.success,
          };

          setLogs((prev) => {
            const index = prev.findIndex((l) => l.activity === logItem.activity);
            if (index >= 0) {
              const updated = [...prev];
              updated[index] = logItem;
              return updated;
            }
            return [...prev, logItem];
          });

          if (data.status === 'FAILED') {
            setValidationError(data.message || 'MES validation failed for this serial.');
            isProcessingRef.current = false;
            setIsProcessing(false);
            setValidatingItem(null);
            sseRef.current?.close();
            sseRef.current = null;
            setTimeout(() => {
              scanInputRef.current?.focus();
              scanInputRef.current?.select();
            }, 60);
            return;
          }

          if (
            data.status === 'SUCCESS' &&
            (data.activity === 'PICK_COMPLETED' || data.activity === 'FILE_GENERATED')
          ) {
            isProcessingRef.current = false;
            setIsProcessing(false);
            setValidatingItem(null);
            sseRef.current?.close();
            sseRef.current = null;

            const doneRecord: CompletedPickRecord = {
              compartment_number: targetItem.compartment_number,
              serial_number: targetItem.serial_number,
              model_number: targetItem.model_number,
              pickedAt: new Date().toLocaleTimeString(),
            };
            setLastCompleted(doneRecord);
            setScanInput('');
            onSerialPickCompleted(targetItem, data.pick_id ?? null);
          }
        },
        (err) => {
          isProcessingRef.current = false;
          setIsProcessing(false);
          setValidatingItem(null);
          sseRef.current?.close();
          sseRef.current = null;
          if (err?.message) {
            setValidationError(err.message);
          }
          setTimeout(() => {
            scanInputRef.current?.focus();
            scanInputRef.current?.select();
          }, 60);
        },
        () => {
          isProcessingRef.current = false;
          setIsProcessing(false);
          sseRef.current = null;
        }
      );
    },
    [activeTarget?.compartment_number, huId, onClearSelectionNotice, onSelectSlot, onSerialPickCompleted]
  );

  const verifyAndRunSerial = useCallback(
    (rawSerial: string) => {
      const canScanOtherBins = totalOpenedBins > 1 && totalBatchRemainingBins > 0;
      if (isProcessingRef.current || (remainingNeededCount <= 0 && !canScanOtherBins)) return;

      const clean = rawSerial.trim();
      if (!clean) {
        setMismatchError('Please scan or enter a serial number.');
        scanInputRef.current?.focus();
        return;
      }

      const lower = clean.toLowerCase();
      setValidationError('');
      setLogs([]);

      // Allow scanning an opened Bin ID directly inside the scanner to open its layout
      if (onSwitchToBinHuId && openedBinIds.length > 1) {
        const compactInput = clean.toUpperCase().replace(/[^A-Z0-9]/g, '');
        const matchesBin = openedBinIds.some((id) => {
          const idUpper = id.toUpperCase();
          return (
            idUpper === clean.toUpperCase() ||
            idUpper.replace(/[^A-Z0-9]/g, '') === compactInput
          );
        });
        if (matchesBin) {
          const switchRes = onSwitchToBinHuId(clean);
          if (switchRes.handled) {
            setMismatchError('');
            setScanInput('');
            setTimeout(() => scanInputRef.current?.focus(), 80);
            return;
          }
        }
      }

      // Strictly only allow picking from the allocated targets (`pickableQueue`) in any order
      if (remainingNeededCount > 0) {
        const matched = pickableQueue.find(
          (item) => item.serial_number.toLowerCase() === lower
        );
        if (matched) {
          startPickValidation(matched);
          return;
        }
      }

      if (onFindAndPickInOtherBin) {
        const crossResult = onFindAndPickInOtherBin(clean, true);
        if (crossResult.handled) {
          setScanInput('');
          return;
        }
        if (crossResult.message) {
          setMismatchError(crossResult.message);
          setTimeout(() => {
            scanInputRef.current?.focus();
            scanInputRef.current?.select();
          }, 40);
          return;
        }
      }

      const outsideAllocated = allEligibleItems.find(
        (item) => item.serial_number.toLowerCase() === lower
      );
      if (outsideAllocated) {
        setMismatchError(
          `Serial ${outsideAllocated.serial_number} (Slot #${outsideAllocated.compartment_number}) is outside the ${totalTargetCount} allocated pick target(s) for this bin.`
        );
      } else {
        const otherModel = otherModelItems.find(
          (o) => o.serial_number.toLowerCase() === lower
        );
        if (otherModel) {
          setMismatchError(
            `Serial ${otherModel.serial_number} (Slot #${otherModel.compartment_number}) belongs to model ${otherModel.model_number} and is not in this pick target.`
          );
        } else {
          setMismatchError(
            remainingNeededCount > 0
              ? `Serial "${clean}" was not found among the ${remainingNeededCount} remaining pick targets in Bin ${huId}.`
              : `Serial "${clean}" was not found among any remaining opened bins.`
          );
        }
      }

      setTimeout(() => {
        scanInputRef.current?.focus();
        scanInputRef.current?.select();
      }, 40);
    },
    [
      remainingNeededCount,
      totalOpenedBins,
      totalBatchRemainingBins,
      pickableQueue,
      allEligibleItems,
      totalTargetCount,
      otherModelItems,
      huId,
      openedBinIds,
      onSwitchToBinHuId,
      onFindAndPickInOtherBin,
      startPickValidation,
    ]
  );

  useEffect(() => {
    if (!pendingAutoPick || isProcessingRef.current) return;
    if (processedAutoPickNonceRef.current === pendingAutoPick.nonce) return;

    const targetItem = pickableQueue.find(
      (item) => item.serial_number.toLowerCase() === pendingAutoPick.serialNumber.toLowerCase()
    );
    if (!targetItem) return;

    processedAutoPickNonceRef.current = pendingAutoPick.nonce;
    onConsumeAutoPick?.();
    const timer = setTimeout(() => {
      startPickValidation(targetItem);
    }, 20);
    return () => clearTimeout(timer);
  }, [pendingAutoPick, pickableQueue, onConsumeAutoPick, startPickValidation]);

  const handleScanInputChange = (nextVal: string) => {
    const now = Date.now();
    if (nextVal.length <= 1 || now - lastKeyTimeRef.current > 120) {
      rapidBurstCountRef.current = 0;
    } else if (now - lastKeyTimeRef.current <= 60) {
      rapidBurstCountRef.current += 1;
    }
    lastKeyTimeRef.current = now;
    const isPasted = pastedScanRef.current;
    pastedScanRef.current = false;

    setScanInput(nextVal);
    if (mismatchError) setMismatchError('');
    if (validationError) setValidationError('');
    onClearSelectionNotice?.();

    if (autoScanTimerRef.current) {
      clearTimeout(autoScanTimerRef.current);
      autoScanTimerRef.current = null;
    }

    if (isProcessingRef.current) return;

    const clean = nextVal.trim();
    if (!clean) return;
    const lower = clean.toLowerCase();

    const allKnownSerials = [
      ...pickableQueue.map((i) => i.serial_number),
      ...allEligibleItems.map((i) => i.serial_number),
      ...holdItems.map((i) => i.serial_number),
      ...otherModelItems.map((i) => i.serial_number),
      ...otherOpenedBinSerials,
    ];
    const hasLongerPrefix = allKnownSerials.some((sn) => {
      const snLower = sn.toLowerCase();
      return snLower !== lower && snLower.startsWith(lower);
    });

    // 0. If scanned text matches an opened Bin ID directly, switch layout to that bin immediately
    if (onSwitchToBinHuId && openedBinIds.length > 1 && !hasLongerPrefix) {
      const compactInput = clean.toUpperCase().replace(/[^A-Z0-9]/g, '');
      const matchesBin = openedBinIds.some((id) => {
        const idUpper = id.toUpperCase();
        return (
          idUpper === clean.toUpperCase() ||
          idUpper.replace(/[^A-Z0-9]/g, '') === compactInput
        );
      });
      if (matchesBin) {
        autoScanTimerRef.current = setTimeout(() => {
          const switchRes = onSwitchToBinHuId(clean);
          if (switchRes.handled) {
            setMismatchError('');
            setScanInput('');
            setTimeout(() => scanInputRef.current?.focus(), 80);
          }
        }, 60);
        return;
      }
    }

    const isPrefixOfAnyKnown =
      allKnownSerials.some((sn) => sn.toLowerCase().startsWith(lower)) ||
      openedBinIds.some((id) => id.toLowerCase().startsWith(lower));

    // 1. Auto-verify & pick immediately once scanned serial matches one of the active bin's allocated targets
    const exactMatch =
      remainingNeededCount > 0
        ? pickableQueue.find((item) => item.serial_number.toLowerCase() === lower)
        : undefined;
    if (exactMatch) {
      autoScanTimerRef.current = setTimeout(
        () => {
          startPickValidation(exactMatch);
        },
        hasLongerPrefix ? 420 : 60
      );
      return;
    }

    // 2. Auto-switch & pick if serial matches another opened bin in multi-bin mode
    const crossBinKnown = otherOpenedBinSerials.some(
      (sn) => sn.toLowerCase() === lower
    );
    if (onFindAndPickInOtherBin && crossBinKnown) {
      autoScanTimerRef.current = setTimeout(
        () => {
          const crossResult = onFindAndPickInOtherBin(clean, false);
          if (crossResult.handled) {
            setScanInput('');
          } else if (crossResult.message) {
            setMismatchError(crossResult.message);
            setTimeout(() => {
              scanInputRef.current?.focus();
              scanInputRef.current?.select();
            }, 40);
          }
        },
        hasLongerPrefix ? 420 : 60
      );
      return;
    }

    // 3. Auto-verify known outside/other-model serials so operator gets immediate feedback without clicking
    const knownNonTargetMatch =
      remainingNeededCount > 0 &&
      (allEligibleItems.some((a) => a.serial_number.toLowerCase() === lower) ||
        otherModelItems.some((o) => o.serial_number.toLowerCase() === lower));
    if (knownNonTargetMatch) {
      autoScanTimerRef.current = setTimeout(
        () => {
          verifyAndRunSerial(clean);
        },
        hasLongerPrefix ? 420 : 80
      );
      return;
    }

    // 4. Auto-verify unknown barcode scans sent by scanner burst / paste even without an Enter suffix
    if (
      !isPrefixOfAnyKnown &&
      clean.length >= 4 &&
      (isPasted || rapidBurstCountRef.current >= 3)
    ) {
      autoScanTimerRef.current = setTimeout(() => {
        verifyAndRunSerial(clean);
      }, 220);
    }
  };

  const handleScanKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Tab' && scanInput.trim() && !isProcessingRef.current) {
      e.preventDefault();
      if (autoScanTimerRef.current) {
        clearTimeout(autoScanTimerRef.current);
        autoScanTimerRef.current = null;
      }
      verifyAndRunSerial(scanInput);
    }
  };

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (autoScanTimerRef.current) {
      clearTimeout(autoScanTimerRef.current);
      autoScanTimerRef.current = null;
    }
    verifyAndRunSerial(scanInput);
  };

  const activeError = validationError || mismatchError || selectionNotice;

  return (
    <div className="pick-scan-panel">
      <style jsx>{`
        .pick-scan-panel {
          background: #ffffff;
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          padding: 12px 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          max-height: calc(100vh - 135px);
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
          overflow-y: auto;
        }

        @media (max-width: 1080px) {
          .pick-scan-panel {
            max-height: none;
          }
        }

        .panel-top-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding-bottom: 8px;
          border-bottom: 1px solid #e2e8f0;
          flex-shrink: 0;
        }

        .fifo-target-card {
          background: linear-gradient(135deg, #fffbeb 0%, #fef3c7 100%);
          border: 1.5px solid #f59e0b;
          border-radius: 9px;
          padding: 10px 12px;
          display: flex;
          flex-direction: column;
          gap: 6px;
          flex-shrink: 0;
        }

        .scanner-box {
          background: #ffffff;
          border: 1.5px solid #cbd5e1;
          border-radius: 8px;
          padding: 3px 5px;
          display: flex;
          align-items: center;
          gap: 6px;
          transition: border-color 0.15s ease, box-shadow 0.15s ease;
        }

        .scanner-box:focus-within {
          border-color: #d97706;
          box-shadow: 0 0 0 3px rgba(217, 119, 6, 0.16);
        }

        .scanner-input {
          flex: 1;
          min-width: 0;
          border: none;
          outline: none;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 12.5px;
          font-weight: 700;
          color: #0f172a;
          padding: 6px 4px;
          background: transparent;
        }

        .fifo-queue-list {
          border: 1px solid #e2e8f0;
          border-radius: 8px;
          background: #f8fafc;
          overflow: hidden;
        }

        .fifo-queue-row {
          width: 100%;
          border: none;
          text-align: left;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          padding: 6px 9px;
          border-bottom: 1px solid #e2e8f0;
          font-size: 11.5px;
          background: #ffffff;
          cursor: pointer;
          transition: background 0.12s ease;
        }

        .fifo-queue-row:hover:not(:disabled) {
          background: #f8fafc;
        }

        .fifo-queue-row:last-child {
          border-bottom: none;
        }

        .fifo-queue-row.is-next {
          background: #fffbeb;
        }
      `}</style>

      {/* Header */}
      <div className="panel-top-header">
        <div className="d-flex align-items-center gap-2">
          <div
            style={{
              width: '28px',
              height: '28px',
              borderRadius: '7px',
              background: 'rgba(217, 119, 6, 0.14)',
              color: '#d97706',
              border: '1px solid rgba(217, 119, 6, 0.35)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              flexShrink: 0,
            }}
          >
            <PackageMinus size={15} />
          </div>
          <div>
            <div className="fw-bold text-dark" style={{ fontSize: '13px' }}>
              Pick Process — Scan &amp; Validate
            </div>
            <div className="text-muted" style={{ fontSize: '11px' }}>
              Pick any of the {totalTargetCount} allocated unit(s) in any order
            </div>
          </div>
        </div>
        <span
          className="badge"
          style={{
            fontSize: '9.5px',
            fontWeight: 800,
            background: '#fff7ed',
            color: '#c2410c',
            border: '1px solid #fed7aa',
          }}
        >
          ANY ORDER
        </span>
      </div>

      {/* Just Completed Banner for Last Serial */}
      {lastCompleted && (
        <div
          className="p-2 rounded border d-flex align-items-center justify-content-between gap-2 flex-shrink-0"
          style={{ background: '#f0fdf4', borderColor: '#86efac', fontSize: '11.5px' }}
        >
          <div className="d-flex align-items-center gap-2">
            <CheckCircle2 size={15} className="text-success flex-shrink-0" />
            <div>
              <strong className="text-success">
                Slot #{lastCompleted.compartment_number} Pick Completed
              </strong>
              <div className="font-monospace text-dark" style={{ fontSize: '11px' }}>
                {lastCompleted.serial_number} · {lastCompleted.model_number} ({lastCompleted.pickedAt})
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Active Pick Targets & Direct Scan-to-Validate Flow */}
      {remainingNeededCount > 0 ? (
        <>
          <div className="fifo-target-card">
            <div className="d-flex align-items-center justify-content-between gap-2 flex-wrap">
              <div className="d-flex align-items-center gap-2">
                <span
                  className="badge"
                  style={{
                    background: activeTarget ? '#0f172a' : '#fde047',
                    color: activeTarget ? '#fde047' : '#090d16',
                    border: '1px solid #eab308',
                    fontSize: '10px',
                    fontWeight: 900,
                  }}
                >
                  {activeTarget
                    ? `SELECTED SLOT #${activeTarget.compartment_number < 10 ? `0${activeTarget.compartment_number}` : activeTarget.compartment_number}`
                    : `${remainingNeededCount} TARGET${remainingNeededCount > 1 ? 'S' : ''} TO PICK`}
                </span>
                {activeTarget && !isProcessing && (
                  <button
                    type="button"
                    className="btn btn-sm btn-link p-0 fw-bold"
                    style={{ fontSize: '10.5px', color: '#92400e', textDecoration: 'underline' }}
                    onClick={() => onSelectSlot(null)}
                  >
                    Clear Selection
                  </button>
                )}
              </div>
              <span className="fw-bold font-monospace" style={{ fontSize: '11.5px', color: '#92400e' }}>
                {completedHistory.length}/{totalTargetCount} Picked
              </span>
            </div>

            {activeTarget ? (
              <div className="bg-white rounded border" style={{ userSelect: 'none', padding: '6px 10px' }}>
                <div className="text-muted" style={{ fontSize: '10px', fontWeight: 700 }}>
                  HIGHLIGHTED SLOT #{activeTarget.compartment_number} (YOU CAN SCAN ANY TARGET)
                </div>
                <div className="font-monospace fw-bold text-dark text-truncate" style={{ fontSize: '13px' }}>
                  {activeTarget.serial_number}
                </div>
                <div className="d-flex align-items-center justify-content-between text-muted mt-1" style={{ fontSize: '11px' }}>
                  <span>
                    Model: <strong className="text-dark">{activeTarget.model_number}</strong>
                  </span>
                  {activeTarget.birth_date && (
                    <span>
                      <Clock size={10} className="me-1" />
                      {new Date(activeTarget.birth_date).toLocaleDateString()}
                    </span>
                  )}
                </div>
              </div>
            ) : (
              <div className="text-dark" style={{ fontSize: '11.5px', lineHeight: 1.4 }}>
                Scan <strong>any</strong> of the {remainingNeededCount} glowing yellow <strong>PICK</strong> slots in Bin{' '}
                <strong className="font-monospace">{huId}</strong> (no order required), or click one to highlight it.
              </div>
            )}
          </div>

          {/* Direct Scan Input -> Auto Verify & Pick (No button click needed) */}
          <form onSubmit={handleFormSubmit} className="d-flex flex-column gap-1 flex-shrink-0">
            <label className="fw-bold text-dark" style={{ fontSize: '11.5px' }}>
              Scan Part Serial Number (Auto Verify &amp; Pick)
            </label>
            <div className="scanner-box">
              <Scan size={16} className="text-muted ms-1 flex-shrink-0" />
              <input
                ref={scanInputRef}
                type="text"
                className="scanner-input"
                placeholder={
                  totalOpenedBins > 1
                    ? `Scan target serial or Bin ID...`
                    : `Scan any of the ${remainingNeededCount} target serials...`
                }
                value={scanInput}
                onChange={(e) => handleScanInputChange(e.target.value)}
                onKeyDown={handleScanKeyDown}
                onPaste={() => {
                  pastedScanRef.current = true;
                }}
                disabled={isProcessing}
                autoComplete="off"
              />
              {scanInput && !isProcessing && (
                <button
                  type="button"
                  className="btn btn-sm btn-link text-muted p-1"
                  onClick={handleClearScanState}
                  title="Clear input"
                >
                  <RotateCcw size={13} />
                </button>
              )}
              <span
                className="badge d-inline-flex align-items-center gap-1 flex-shrink-0"
                style={{
                  fontSize: '10px',
                  fontWeight: 800,
                  padding: '5px 8px',
                  borderRadius: '6px',
                  background: isProcessing ? '#fffbeb' : '#f0fdf4',
                  color: isProcessing ? '#b45309' : '#15803d',
                  border: isProcessing ? '1px solid #fcd34d' : '1px solid #86efac',
                }}
              >
                {isProcessing ? (
                  <>
                    <Loader2 size={11} className="spin-animation" />
                    <span>PICKING...</span>
                  </>
                ) : (
                  <>
                    <Zap size={11} />
                    <span>AUTO</span>
                  </>
                )}
              </span>
            </div>
            <div className="text-muted" style={{ fontSize: '10.5px' }}>
              {validatingItem
                ? `Auto-verifying Slot #${validatingItem.compartment_number} (${validatingItem.serial_number}) in MES...`
                : `Restricted to the ${totalTargetCount} allocated unit(s) only (${remainingNeededCount} remaining).`}
            </div>
          </form>

          {/* Mismatch, Selection Notice, or Validation Error */}
          {activeError && (
            <div
              className="p-2 rounded border d-flex align-items-start gap-2 flex-shrink-0"
              style={{
                background: '#fef2f2',
                borderColor: '#fecaca',
                color: '#991b1b',
                fontSize: '11.5px',
              }}
            >
              <AlertCircle size={15} className="flex-shrink-0 mt-1 text-danger" />
              <span>{activeError}</span>
            </div>
          )}

          {/* Live Validation Timeline & Log (contained scroll) */}
          {(isProcessing || logs.length > 0) && (
            <div className="p-2 rounded border bg-light d-flex flex-column gap-2 flex-shrink-0">
              <div className="d-flex align-items-center justify-content-between">
                <strong style={{ fontSize: '11.5px', color: '#0f172a' }}>
                  Live MES Pick Validation
                </strong>
                {isProcessing && <Loader2 size={13} className="spin-animation text-warning" />}
              </div>

              <TimelineProgress steps={BIN_PICK_STEPS} logs={logs} isProcessing={isProcessing} />

              <div
                ref={logsBoxRef}
                className="p-2 bg-white rounded border overflow-auto"
                style={{ maxHeight: '110px', fontSize: '11px', fontFamily: 'monospace' }}
              >
                {logs.map((log, idx) => (
                  <div
                    key={`${log.activity}-${idx}`}
                    className={`py-1 ${log.status === 'FAILED'
                      ? 'text-danger fw-bold'
                      : log.status === 'SUCCESS'
                        ? 'text-success'
                        : 'text-primary'
                      }`}
                  >
                    [{log.status}] {log.activity}: {log.message || 'Processed'}
                  </div>
                ))}
              </div>
            </div>
          )}
        </>
      ) : (
        /* Target Finished State */
        <div
          className="p-3 rounded border text-center d-flex flex-column align-items-center gap-2 flex-shrink-0"
          style={{ background: '#f0fdf4', borderColor: '#86efac' }}
        >
          <CheckCircle2 size={28} className="text-success" />
          <div className="fw-bold text-success" style={{ fontSize: '13.5px' }}>
            {completedHistory.length > 0
              ? totalOpenedBins > 1 && totalBatchRemainingBins === 0
                ? `All ${totalOpenedBins} Opened Bins Completed!`
                : `Bin ${huId} Completed (${completedHistory.length} / ${totalTargetCount || completedHistory.length})!`
              : 'No Available Units to Pick'}
          </div>
          <div className="text-muted" style={{ fontSize: '11.5px' }}>
            {completedHistory.length > 0
              ? `${completedHistory.length} serial(s) validated in MES and cleared from Bin ${huId}.`
              : `No available compartments remain in Bin ${huId}.`}
          </div>

          {totalOpenedBins > 1 && totalBatchRemainingBins > 0 && (
            <form onSubmit={handleFormSubmit} className="w-100 mt-1 d-flex flex-column gap-1">
              <div className="scanner-box">
                <Scan size={15} className="text-muted ms-1 flex-shrink-0" />
                <input
                  ref={scanInputRef}
                  type="text"
                  className="scanner-input"
                  placeholder="Scan serial from any remaining opened bin..."
                  value={scanInput}
                  onChange={(e) => handleScanInputChange(e.target.value)}
                  onKeyDown={handleScanKeyDown}
                  onPaste={() => {
                    pastedScanRef.current = true;
                  }}
                  disabled={isProcessing}
                  autoComplete="off"
                />
                <span
                  className="badge d-inline-flex align-items-center gap-1 flex-shrink-0"
                  style={{
                    fontSize: '10px',
                    fontWeight: 800,
                    padding: '4px 7px',
                    borderRadius: '6px',
                    background: '#f0fdf4',
                    color: '#15803d',
                    border: '1px solid #86efac',
                  }}
                >
                  <Zap size={10} />
                  <span>AUTO</span>
                </span>
              </div>
              {activeError && (
                <div className="text-danger text-start" style={{ fontSize: '11px' }}>
                  {activeError}
                </div>
              )}
            </form>
          )}

          <div className="d-flex align-items-center justify-content-center gap-2 flex-wrap mt-1">
            {nextRemainingBinHuId && onSwitchToNextBin && totalBatchRemainingBins > 0 && (
              <button
                type="button"
                className="btn btn-sm btn-warning fw-bold d-inline-flex align-items-center gap-1"
                onClick={onSwitchToNextBin}
              >
                <span>
                  Next Bin: {nextRemainingBinHuId} ({totalBatchRemainingBins} left)
                </span>
                <ArrowRight size={13} />
              </button>
            )}
            <button
              type="button"
              className={`btn btn-sm ${nextRemainingBinHuId && totalBatchRemainingBins > 0 ? 'btn-outline-success' : 'btn-success'} fw-bold d-inline-flex align-items-center gap-1`}
              onClick={onBackToPlan}
            >
              <ArrowLeft size={13} />
              <span>Back to Pick Workstation</span>
            </button>
          </div>
        </div>
      )}

      {/* Allocated Pick Targets List (No order numbers, click any to highlight) */}
      {pickableQueue.length > 0 && (
        <div className="d-flex flex-column gap-1 flex-shrink-0">
          <div className="d-flex align-items-center justify-content-between" style={{ fontSize: '11px' }}>
            <strong className="text-secondary">
              Allocated Pick Targets ({pickableQueue.length})
            </strong>
            <span className="text-muted">Any order · Click to highlight</span>
          </div>
          <div className="fifo-queue-list" style={{ maxHeight: '165px', overflowY: 'auto' }}>
            {pickableQueue.map((item) => {
              const isSelectedRow = activeTarget?.compartment_number === item.compartment_number;
              return (
                <button
                  key={`${item.compartment_number}-${item.serial_number}`}
                  type="button"
                  disabled={isProcessing}
                  onClick={() =>
                    onSelectSlot(
                      isSelectedRow ? null : item.compartment_number
                    )
                  }
                  className={`fifo-queue-row ${isSelectedRow ? 'is-next' : ''}`}
                >
                  <div className="d-flex align-items-center gap-2" style={{ minWidth: 0 }}>
                    <span
                      className="fw-bold font-monospace flex-shrink-0"
                      style={{
                        background: isSelectedRow ? '#0f172a' : '#f1f5f9',
                        color: isSelectedRow ? '#fde047' : '#0f172a',
                        border: isSelectedRow ? '1px solid #0f172a' : '1px solid #cbd5e1',
                        borderRadius: '4px',
                        padding: '1px 6px',
                        fontSize: '10.5px',
                      }}
                    >
                      S#{item.compartment_number < 10 ? `0${item.compartment_number}` : item.compartment_number}
                    </span>
                    <span className="font-monospace text-truncate text-dark fw-semibold">
                      {item.serial_number}
                    </span>
                    {item.pick_status === 'HOLD' && (
                      <span
                        className="badge bg-danger text-white flex-shrink-0"
                        style={{ fontSize: '9px', padding: '1px 5px' }}
                        title={item.hold_reason || 'On Hold'}
                      >
                        HOLD
                      </span>
                    )}
                  </div>
                  <span
                    className={`font-monospace ${isSelectedRow ? 'fw-bold text-warning-emphasis' : 'text-muted'}`}
                    style={{ fontSize: '10px', flexShrink: 0 }}
                  >
                    {isSelectedRow ? 'SELECTED' : item.model_number}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* ON HOLD Units in Bin Notice */}
      {holdItems.length > 0 && (
        <div
          className="p-2 rounded border d-flex flex-column gap-1 flex-shrink-0"
          style={{ background: '#fef2f2', borderColor: '#fecaca', fontSize: '11px' }}
        >
          <div className="fw-bold text-danger d-flex align-items-center gap-1">
            <Lock size={12} />
            <span>ON HOLD Units in Bin ({holdItems.length} — Pick Allowed)</span>
          </div>
          {holdItems.map((h) => (
            <div key={h.serial_number} className="font-monospace text-danger">
              Slot #{h.compartment_number}: {h.serial_number}
              {h.hold_reason && (
                <span className="fw-normal ms-1" style={{ fontFamily: 'inherit', color: '#7f1d1d' }}>
                  — {h.hold_reason}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Completed Picks in Session */}
      {completedHistory.length > 0 && (
        <div className="d-flex flex-column gap-1 mt-auto pt-2 border-top flex-shrink-0">
          <strong className="text-success" style={{ fontSize: '11px' }}>
            Completed in This Bin ({completedHistory.length})
          </strong>
          <div className="fifo-queue-list" style={{ maxHeight: '120px', overflowY: 'auto' }}>
            {completedHistory.map((done) => (
              <div
                key={`${done.compartment_number}-${done.serial_number}`}
                className="fifo-queue-row"
                style={{ cursor: 'default' }}
              >
                <div className="d-flex align-items-center gap-2 text-success" style={{ minWidth: 0 }}>
                  <Check size={12} className="flex-shrink-0" />
                  <span
                    className="fw-bold font-monospace flex-shrink-0"
                    style={{
                      background: '#dcfce7',
                      color: '#166534',
                      border: '1px solid #bbf7d0',
                      borderRadius: '4px',
                      padding: '1px 5px',
                      fontSize: '10px',
                    }}
                  >
                    S#{done.compartment_number < 10 ? `0${done.compartment_number}` : done.compartment_number}
                  </span>
                  <span className="font-monospace text-dark text-truncate">{done.serial_number}</span>
                </div>
                <span className="text-muted" style={{ fontSize: '10px' }}>
                  {done.pickedAt}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
