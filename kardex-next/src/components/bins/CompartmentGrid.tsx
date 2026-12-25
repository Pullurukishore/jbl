'use client';

import React from 'react';
import { Compartment } from '@/types/hu';
import { Check, Plus, Lock, Cpu, Zap, Radio, ArrowUp, ArrowDown } from 'lucide-react';

interface CompartmentGridProps {
  compartments: Compartment[];
  onSelectEmpty?: (compartmentNumber: number) => void;
  onSelectOccupied?: (compartment: Compartment) => void;
  selectedCompartment?: number | null;
  disabled?: boolean;
  huId?: string;
  binName?: string;
  binType?: string;
  mode?: 'put' | 'pick';
  enforceOrder?: boolean;
  fifoOrderMap?: Record<number, number>;
  justPickedSlots?: Record<number, { serial_number: string; model_number?: string }>;
}

export const CompartmentGrid: React.FC<CompartmentGridProps> = ({
  compartments,
  onSelectEmpty,
  onSelectOccupied,
  selectedCompartment,
  disabled = false,
  huId,
  binName,
  binType,
  mode = 'put',
  enforceOrder = true,
  fifoOrderMap,
  justPickedSlots,
}) => {
  const isPickMode = mode === 'pick';
  const isVerticalBin =
    binName === 'CON_BIND' ||
    (binType && binType.toLowerCase().includes('vertical'));

  const layoutMode: 'horizontal' | 'vertical' = isVerticalBin ? 'vertical' : 'horizontal';

  const sortedCompartments = [...compartments].sort(
    (a, b) => a.compartment_number - b.compartment_number
  );

  // Physical Kardex Power Pick System (PPS) 2x15 layout:
  // Top Row (Row 1): Even numbers in ascending order (2, 4, 6, 8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30)
  // Bottom Row (Row 2): Odd numbers in ascending order (1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29)
  const horizontalCompartments = [...sortedCompartments].sort((a, b) => {
    const aIsEven = a.compartment_number % 2 === 0;
    const bIsEven = b.compartment_number % 2 === 0;
    if (aIsEven && !bIsEven) return -1;
    if (!aIsEven && bIsEven) return 1;
    return a.compartment_number - b.compartment_number;
  });

  const isSlotPicked = (c: Compartment) =>
    isPickMode
      ? Boolean(justPickedSlots?.[c.compartment_number])
      : !!c.serial_number &&
        !c.put?.text_file_downloaded &&
        (c.put?.pick_status === 'PICKED' || c.status === 'EMPTY');

  const isSlotOccupied = (c: Compartment) =>
    c.status === 'OCCUPIED' && !isSlotPicked(c);

  const occupiedCount = compartments.filter(isSlotOccupied).length;
  const holdCount = compartments.filter(
    (c) => isSlotOccupied(c) && c.put?.pick_status === 'HOLD'
  ).length;
  const pickedCount = compartments.filter(isSlotPicked).length;
  const emptyCount = compartments.length - occupiedCount - pickedCount;
  const pickTargetCount = isPickMode
    ? sortedCompartments.filter((c) => isSlotOccupied(c) && Boolean(fifoOrderMap?.[c.compartment_number])).length
    : 0;

  // Identify the lowest empty slot number in PUT mode to give it the "Next Target" highlight
  const nextTargetComp =
    !disabled && !isPickMode
      ? sortedCompartments.find((c) => !isSlotOccupied(c) && !isSlotPicked(c))?.compartment_number
      : null;

  // Partition compartments for Vertical Layout (Bottom-to-Top: Slots 1–15 & 16–30, with 1 & 16 at bottom)
  const bank1All = compartments.filter((c) => c.compartment_number >= 1 && c.compartment_number <= 15);
  const bank2All = compartments.filter((c) => c.compartment_number >= 16 && c.compartment_number <= 30);

  const bank1Comps = [...bank1All].sort((a, b) => b.compartment_number - a.compartment_number);
  const bank2Comps = [...bank2All].sort((a, b) => b.compartment_number - a.compartment_number);

  const bank1Occupied = bank1All.filter(isSlotOccupied).length;
  const bank2Occupied = bank2All.filter(isSlotOccupied).length;

  const renderVerticalPocket = (comp: Compartment) => {
    const isPicked = isSlotPicked(comp);
    const isOccupied = isSlotOccupied(comp);
    const sessionPicked = isPickMode ? justPickedSlots?.[comp.compartment_number] : undefined;
    const fifoRank = isPickMode && isOccupied ? fifoOrderMap?.[comp.compartment_number] : undefined;
    const isTargetSlot = isOccupied && Boolean(fifoRank);
    const isPickTarget = isPickMode && isOccupied && selectedCompartment === comp.compartment_number;
    const isHold = isOccupied && comp.put?.pick_status === 'HOLD';
    const isHoldSlot = isOccupied && !isTargetSlot && !isPickTarget && isHold;
    const isDimmedNonTarget = isPickMode && isOccupied && !isTargetSlot && !isPickTarget && !isHold;
    const isPickedInPickMode = isPicked && isPickMode;
    const isSelected = !isPickMode && selectedCompartment === comp.compartment_number;
    const isNextTarget = !isOccupied && !isPicked && comp.compartment_number === nextTargetComp;
    const isClickable = !isOccupied && !isPicked && !disabled && !isPickMode && !!onSelectEmpty;
    const isOccupiedClickable = isOccupied && !disabled && !!onSelectOccupied;
    const isPickedClickable = isPicked && !disabled && !isPickMode && !!onSelectOccupied;

    let pocketClass = 'vertical-pocket-row';
    if (isPickTarget) {
      pocketClass += ' pick-target';
    } else if (isTargetSlot) {
      pocketClass += ' fifo-queued';
    } else if (isSelected) {
      pocketClass += ' scanning-active';
    } else if (isHoldSlot) {
      pocketClass += isPickMode ? ' occupied slot-hold pick-hold' : ' occupied slot-hold';
    } else if (isDimmedNonTarget) {
      pocketClass += ' occupied pick-dimmed';
    } else if (isOccupied) {
      pocketClass += ' occupied';
    } else if (isPickedInPickMode) {
      pocketClass += ' picked-done';
    } else if (isPicked) {
      pocketClass += ' picked';
    } else if (isNextTarget) {
      pocketClass += ' next-target';
    } else if (isPickMode) {
      pocketClass += ' empty-standard pick-dimmed-empty';
    } else {
      pocketClass += ' empty-standard';
    }

    if (disabled) {
      pocketClass += ' disabled';
    }

    const displaySerial = sessionPicked?.serial_number || comp.serial_number || comp.put?.serial_number;
    const displayModel = sessionPicked?.model_number || comp.material_name || comp.put?.model_number;
    const displayHoldReason = comp.put?.hold_reason || null;
    const displayRevision = comp.put?.revision || 'N/A';
    const displayBatch = comp.put?.batch_id || 'N/A';
    const displayFamily = comp.put?.family_text || 'N/A';
    const metaLabel = `Rev: ${displayRevision} | Batch: ${displayBatch} | Family: ${displayFamily}`;

    return (
      <div
        key={comp.id}
        className={pocketClass}
        onClick={() => {
          if (isClickable && onSelectEmpty) {
            onSelectEmpty(comp.compartment_number);
          } else if (isOccupiedClickable && onSelectOccupied) {
            onSelectOccupied(comp);
          } else if (isPickedClickable && onSelectOccupied) {
            onSelectOccupied(comp);
          }
        }}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '3px 8px',
          borderRadius: '5px',
          minHeight: isTargetSlot || isPickTarget ? '26px' : '23px',
          gap: '6px',
          cursor:
            isClickable ||
            (isOccupiedClickable && (!isPickMode || enforceOrder || isTargetSlot)) ||
            isPickedClickable
              ? 'pointer'
              : 'default',
          transition: 'all 0.14s ease',
        }}
        title={
          isPicked
            ? `Pocket #${comp.compartment_number} | PICKED | Serial: ${displaySerial || 'N/A'} | Model: ${displayModel || 'N/A'} | ${metaLabel}`
            : isPickTarget
              ? `Pocket #${comp.compartment_number} | ${enforceOrder && fifoRank ? `FIFO #${fifoRank}` : 'SELECTED'} TARGET TO PICK | Serial: ${displaySerial || 'N/A'} | ${metaLabel}`
              : isOccupied
                ? `Pocket #${comp.compartment_number} | ${isHold ? `ON HOLD${displayHoldReason ? ` (${displayHoldReason})` : ''} | ` : fifoRank ? 'ALLOCATED PICK TARGET | ' : 'LOADED | '}Serial: ${displaySerial || 'N/A'} | Model: ${displayModel || 'N/A'} | ${metaLabel}`
                : disabled || isPickMode
                  ? `Pocket #${comp.compartment_number} (Empty)`
                  : isNextTarget
                    ? `Pocket #${comp.compartment_number} [NEXT SCAN TARGET] - Click to scan`
                    : `Pocket #${comp.compartment_number} - Click to scan`
        }
      >
        {/* Left Cluster: Gold Pins, Slot Number Badge, LED Status Dot */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '5px', flexShrink: 0 }}>
          {/* Gold PCB contact pins */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: '1px', opacity: isPicked || isDimmedNonTarget ? 0.3 : 0.9 }}>
            <div style={{ width: '3px', height: '2px', background: isPickedInPickMode || isDimmedNonTarget ? '#64748b' : '#fde047', borderRadius: '0.5px' }} />
            <div style={{ width: '3px', height: '2px', background: isPickedInPickMode || isDimmedNonTarget ? '#64748b' : '#fde047', borderRadius: '0.5px' }} />
            <div style={{ width: '3px', height: '2px', background: isPickedInPickMode || isDimmedNonTarget ? '#64748b' : '#fde047', borderRadius: '0.5px' }} />
          </div>

          <span
            style={{
              fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
              fontSize: isTargetSlot || isPickTarget ? '13.5px' : '12.5px',
              fontWeight: 900,
              padding: '2px 7px',
              borderRadius: '4px',
              letterSpacing: '0.2px',
              lineHeight: 1.05,
              color: isPickTarget
                ? '#090d16'
                : isTargetSlot
                  ? '#090d16'
                  : isPickedInPickMode
                    ? '#d1fae5'
                    : isPicked
                      ? '#090d16'
                      : isDimmedNonTarget
                        ? '#e2e8f0'
                        : isHoldSlot
                          ? '#ffffff'
                          : isOccupied
                            ? '#ffffff'
                            : isSelected || isNextTarget
                              ? '#ffffff'
                              : '#e2e8f0',
              background: isPickTarget
                ? '#ffffff'
                : isTargetSlot
                  ? '#fde047'
                  : isPickedInPickMode
                    ? '#065f46'
                    : isPicked
                      ? '#fbbf24'
                      : isDimmedNonTarget
                        ? '#1e293b'
                        : isHoldSlot
                          ? '#dc2626'
                          : isOccupied
                            ? '#059669'
                            : isSelected || isNextTarget
                              ? '#2563eb'
                              : '#1e293b',
              border: isPickTarget
                ? '1.5px solid #090d16'
                : isTargetSlot
                  ? '1px solid #fef08a'
                  : isPickedInPickMode
                    ? '1px solid #34d399'
                    : isPicked
                      ? '1px solid #fde68a'
                      : isDimmedNonTarget
                        ? '1px solid #475569'
                        : isHoldSlot
                          ? '1px solid #fca5a5'
                          : isOccupied
                            ? '1px solid #34d399'
                            : isSelected || isNextTarget
                              ? '1px solid #93c5fd'
                              : '1px solid #475569',
            }}
          >
            #{comp.compartment_number < 10 ? `0${comp.compartment_number}` : comp.compartment_number}
          </span>

          {(isTargetSlot || isPickTarget) && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '9px',
                fontWeight: 900,
                padding: '1px 6px',
                borderRadius: '3px',
                letterSpacing: '0.4px',
                color: '#090d16',
                background: isPickTarget ? '#ffffff' : '#fde047',
                boxShadow: '0 0 8px rgba(250, 204, 21, 0.65)',
              }}
            >
              {enforceOrder && fifoRank ? `FIFO #${fifoRank}` : 'PICK'}
            </span>
          )}

          {isOccupied && !isPickTarget && !isTargetSlot && (
            <div
              style={{
                width: '6px',
                height: '6px',
                borderRadius: '50%',
                background: isHold ? '#f87171' : isDimmedNonTarget ? '#475569' : '#34d399',
                boxShadow: isHold
                  ? '0 0 6px #ef4444'
                  : isDimmedNonTarget
                    ? 'none'
                    : '0 0 6px #34d399, 0 0 2px #10b981',
              }}
              title={isHold ? 'Serial ON HOLD' : 'Module Seated - PASS & STORED'}
            />
          )}
          {(isPicked || isPickTarget || isTargetSlot) && (
            <div
              style={{
                width: isPickTarget || isTargetSlot ? '7px' : '6px',
                height: isPickTarget || isTargetSlot ? '7px' : '6px',
                borderRadius: '50%',
                background: isPickedInPickMode ? '#34d399' : isPickTarget ? '#ffffff' : '#fde047',
                boxShadow: isPickedInPickMode
                  ? 'none'
                  : '0 0 8px #fde047, 0 0 3px #facc15',
              }}
              title={isPickTarget ? 'Selected Pick Target' : isTargetSlot ? 'Allocated Pick Target' : 'Pick Completed'}
            />
          )}
          {isSelected && <Radio size={10} className="text-light" />}
          {!isOccupied && !isPicked && !isSelected && isNextTarget && (
            <Zap size={9} className="text-primary" />
          )}
        </div>

        {/* Center Content: Serial Number and Material / Model Name */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0, margin: '0 4px' }}>
          {isPicked && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0 }}>
              <span
                style={{
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                  fontSize: '12px',
                  fontWeight: 800,
                  color: isPickedInPickMode ? '#a7f3d0' : '#fbbf24',
                  whiteSpace: 'normal',
                  overflowWrap: 'anywhere',
                  wordBreak: 'break-all',
                  lineHeight: 1.15,
                  minWidth: 0,
                }}
              >
                ✓ {displaySerial || 'PICKED PART'}
              </span>
              <span
                style={{
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                  fontSize: '11px',
                  fontWeight: 800,
                  color: isPickedInPickMode ? '#6ee7b7' : '#f59e0b',
                  background: isPickedInPickMode ? 'rgba(6, 78, 59, 0.35)' : 'rgba(245, 158, 11, 0.15)',
                  border: isPickedInPickMode ? '1px solid rgba(52, 211, 153, 0.35)' : '1px solid rgba(245, 158, 11, 0.3)',
                  borderRadius: '3px',
                  padding: '1.5px 6px',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
              >
                {displayModel || 'PICKED'}
              </span>
            </div>
          )}

          {isOccupied && (
            <div style={{ display: 'flex', alignItems: 'center', gap: '6px', flex: 1, minWidth: 0 }}>
              <span
                style={{
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                  fontSize: isTargetSlot || isPickTarget ? '12.5px' : '12px',
                  fontWeight: isTargetSlot || isPickTarget ? 900 : 800,
                  color: isDimmedNonTarget ? '#94a3b8' : '#ffffff',
                  whiteSpace: 'normal',
                  overflowWrap: 'anywhere',
                  wordBreak: 'break-all',
                  lineHeight: 1.15,
                  minWidth: 0,
                }}
              >
                {displaySerial || 'SEATED PART'}
              </span>
              {displayModel && (
                <span
                  style={{
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                    fontSize: '11px',
                    fontWeight: 800,
                    color: isDimmedNonTarget
                      ? '#94a3b8'
                      : isHoldSlot
                        ? '#fecaca'
                        : isTargetSlot || isPickTarget
                          ? '#fef08a'
                          : '#fbbf24',
                    background: isDimmedNonTarget
                      ? 'rgba(30, 41, 59, 0.7)'
                      : isHoldSlot
                        ? 'rgba(153, 27, 27, 0.65)'
                        : 'rgba(245, 158, 11, 0.22)',
                    border: isDimmedNonTarget
                      ? '1px solid #334155'
                      : isHoldSlot
                        ? '1px solid rgba(248, 113, 113, 0.55)'
                        : '1px solid rgba(253, 224, 71, 0.45)',
                    borderRadius: '3px',
                    padding: '1.5px 6px',
                    whiteSpace: 'nowrap',
                    flexShrink: 0,
                  }}
                  title={displayModel}
                >
                  {displayModel}
                </span>
              )}
              <span
                style={{
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                  fontSize: '7.5px',
                  fontWeight: 700,
                  color: isDimmedNonTarget ? '#64748b' : '#94a3b8',
                  whiteSpace: 'nowrap',
                  flexShrink: 0,
                }}
                title={metaLabel}
              >
                {displayRevision}·{displayBatch}·{displayFamily}
              </span>
              {isHold && displayHoldReason && (
                <span
                  style={{
                    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                    fontSize: '7.5px',
                    fontWeight: 700,
                    color: '#fecaca',
                    background: 'rgba(153, 27, 27, 0.65)',
                    border: '1px solid rgba(248, 113, 113, 0.45)',
                    borderRadius: '2px',
                    padding: '0.5px 4px',
                    maxWidth: '140px',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                  title={displayHoldReason}
                >
                  {displayHoldReason}
                </span>
              )}
            </div>
          )}

          {isSelected && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '9.5px',
                fontWeight: 800,
                color: '#93c5fd',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              Scanning Active Target...
            </span>
          )}

          {!isOccupied && !isPicked && !isSelected && isNextTarget && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '9.5px',
                fontWeight: 700,
                color: '#60a5fa',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              + Next Empty Slot (Click to scan)
            </span>
          )}

          {!isOccupied && !isPicked && !isSelected && !isNextTarget && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '9.5px',
                fontWeight: 600,
                color: '#475569',
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              {isPickMode ? 'Empty' : disabled ? 'Locked in Kardex' : 'Open Slot (Click to scan)'}
            </span>
          )}
        </div>

        {/* Right Cluster: Status Badge */}
        <div style={{ display: 'flex', alignItems: 'center', gap: '4px', flexShrink: 0 }}>
          {isPicked && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '8.5px',
                fontWeight: 800,
                padding: '1px 5px',
                borderRadius: '3px',
                color: isPickedInPickMode ? '#34d399' : '#fbbf24',
                background: isPickedInPickMode ? 'rgba(6, 78, 59, 0.45)' : 'rgba(120, 53, 15, 0.7)',
                border: isPickedInPickMode ? '1px solid rgba(52, 211, 153, 0.45)' : '1px solid rgba(245, 158, 11, 0.5)',
              }}
            >
              {isPickedInPickMode ? 'OUT ✓' : 'PICKED ✓'}
            </span>
          )}

          {isOccupied && (isPickTarget || isTargetSlot) && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '9px',
                fontWeight: 900,
                padding: '1.5px 7px',
                borderRadius: '3px',
                letterSpacing: '0.4px',
                color: '#090d16',
                background: isPickTarget ? '#ffffff' : '#fde047',
                border: isPickTarget ? '1px solid #ffffff' : '1px solid #fef08a',
                boxShadow: '0 0 10px rgba(250, 204, 21, 0.7)',
              }}
            >
              PICK NOW
            </span>
          )}

          {isOccupied && !isPickTarget && !isTargetSlot && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '8.5px',
                fontWeight: 800,
                padding: '1px 5px',
                borderRadius: '3px',
                color: isHold ? '#fca5a5' : isDimmedNonTarget ? '#64748b' : '#34d399',
                background: isHold
                  ? 'rgba(127, 29, 29, 0.7)'
                  : isDimmedNonTarget
                    ? '#0f172a'
                    : 'rgba(6, 78, 59, 0.7)',
                border: isHold
                  ? '1px solid rgba(239, 68, 68, 0.5)'
                  : isDimmedNonTarget
                    ? '1px solid #1e293b'
                    : '1px solid rgba(16, 185, 129, 0.5)',
              }}
            >
              {isHold ? 'ON HOLD' : isDimmedNonTarget ? 'STORED' : 'PASS • STORED'}
            </span>
          )}

          {isSelected && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '8.5px',
                fontWeight: 800,
                padding: '1px 5px',
                borderRadius: '3px',
                color: '#93c5fd',
                background: 'rgba(30, 58, 138, 0.7)',
                border: '1px solid rgba(59, 130, 246, 0.6)',
              }}
            >
              ACTIVE
            </span>
          )}

          {!isOccupied && !isPicked && !isSelected && isNextTarget && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '8.5px',
                fontWeight: 800,
                padding: '1px 5px',
                borderRadius: '3px',
                color: '#60a5fa',
                background: 'rgba(30, 58, 138, 0.5)',
                border: '1px dashed #3b82f6',
              }}
            >
              NEXT
            </span>
          )}

          {!isOccupied && !isPicked && !isSelected && !isNextTarget && (
            <span
              style={{
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                fontSize: '8.5px',
                fontWeight: 800,
                padding: '1px 5px',
                borderRadius: '3px',
                color: '#475569',
                background: '#0d1322',
                border: '1px solid #1e293b',
              }}
            >
              {isPickMode ? 'EMPTY' : disabled ? 'LOCKED' : 'EMPTY'}
            </span>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="esd-tote-container">
      <style jsx>{`
        /* Molded ESD Industrial Tote Outer Casing */
        .esd-tote-container {
          background: linear-gradient(180deg, #111827 0%, #0b0f19 50%, #030712 100%);
          border: 2px solid #1f293d;
          border-radius: 10px;
          padding: 6px 8px;
          box-shadow: 0 8px 24px -6px rgba(0, 0, 0, 0.7),
                      inset 0 1px 1px rgba(255, 255, 255, 0.08),
                      inset 0 -2px 4px rgba(0, 0, 0, 0.9);
          position: relative;
          width: 100%;
          flex: 1;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          user-select: none;
          overflow-x: hidden;
          min-width: 0;
        }

        /* Molded Outer Lip & Carry Grips */
        .tote-top-lip {
          display: flex;
          align-items: center;
          justify-content: space-between;
          background: #080d1a;
          border: 1px solid #1e293b;
          border-radius: 6px;
          padding: 3px 8px;
          margin-bottom: 5px;
          box-shadow: inset 0 2px 5px rgba(0, 0, 0, 0.6);
          flex-shrink: 0;
          flex-wrap: wrap;
          gap: 6px;
        }

        .handle-grip-recess {
          width: 28px;
          height: 6px;
          background: #030712;
          border: 1px solid #334155;
          border-radius: 9999px;
          box-shadow: inset 0 2px 4px rgba(0, 0, 0, 0.9);
        }

        .tote-spec-label {
          display: flex;
          align-items: center;
          gap: 5px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 9px;
          font-weight: 700;
          color: #94a3b8;
          letter-spacing: 0.3px;
          text-transform: uppercase;
        }

        .esd-badge {
          display: inline-flex;
          align-items: center;
          gap: 2px;
          background: rgba(234, 179, 8, 0.15);
          color: #facc15;
          border: 1px solid rgba(234, 179, 8, 0.35);
          padding: 1px 4px;
          border-radius: 3px;
          font-size: 8px;
          font-weight: 800;
          letter-spacing: 0.4px;
        }

        .tote-telemetry {
          display: flex;
          align-items: center;
          gap: 8px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 8.5px;
          font-weight: 700;
          flex-wrap: wrap;
        }

        .telemetry-loaded {
          color: #34d399;
          display: flex;
          align-items: center;
          gap: 4px;
        }

        .telemetry-empty {
          color: #64748b;
          display: flex;
          align-items: center;
          gap: 4px;
        }

        .indicator-dot {
          width: 6px;
          height: 6px;
          border-radius: 50%;
        }

        /* Recessed Internal Socket Deck - 2 Rows x 15 Columns */
        .socket-deck {
          background: #040711;
          border: 1.5px solid #1a2234;
          border-radius: 10px;
          padding: 10px 6px;
          box-shadow: inset 0 6px 18px rgba(0, 0, 0, 0.85);
          display: grid;
          grid-template-columns: repeat(15, minmax(0, 1fr));
          grid-template-rows: repeat(2, minmax(200px, 1fr));
          column-gap: 4px;
          row-gap: 10px;
          width: 100%;
          min-width: 0;
          flex: 1 1 auto;
          align-content: stretch;
        }

        /* Individual Physical Socket Pocket */
        .socket-pocket {
          border-radius: 6px;
          height: 100%;
          min-height: 200px;
          padding: 6px 3px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          position: relative;
          transition: all 0.18s cubic-bezier(0.4, 0, 0.2, 1);
          overflow: hidden;
          min-width: 0;
        }

        /* OCCUPIED / SEATED PCB CARD */
        .socket-pocket.occupied {
          background: linear-gradient(180deg, #091e16 0%, #04140e 55%, #020b08 100%);
          border: 1.5px solid rgba(16, 185, 129, 0.5);
          box-shadow: 0 0 10px rgba(16, 185, 129, 0.12),
                      inset 0 1px 0 rgba(110, 231, 183, 0.2),
                      inset 0 -2px 4px rgba(0, 0, 0, 0.8);
          cursor: default;
        }

        .socket-pocket.occupied:hover {
          border-color: #10b981;
          box-shadow: 0 0 16px rgba(16, 185, 129, 0.25),
                      inset 0 1px 0 rgba(110, 231, 183, 0.35);
          transform: translateY(-1px);
        }

        /* Top Group in Socket */
        .pocket-top-group {
          display: flex;
          flex-direction: column;
          gap: 2px;
          flex-shrink: 0;
          width: 100%;
        }

        /* PCB Gold Edge Contacts at top of card */
        .pcb-edge-contacts {
          display: flex;
          justify-content: center;
          gap: 1.5px;
          margin-bottom: 2px;
          opacity: 0.85;
        }

        .pcb-pin {
          width: 3px;
          height: 4px;
          background: linear-gradient(180deg, #f59e0b 0%, #d97706 100%);
          border-radius: 1px 1px 0 0;
          box-shadow: 0 1px 2px rgba(0, 0, 0, 0.5);
        }

        /* Header bar in socket */
        .pocket-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 2px;
          padding: 0 1px;
        }

        .slot-badge-occupied {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 13px;
          font-weight: 900;
          color: #ffffff;
          background: #059669;
          border: 1px solid #34d399;
          padding: 2px 5px;
          border-radius: 4px;
          letter-spacing: 0.2px;
          line-height: 1.05;
        }

        .status-led-green {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #34d399;
          box-shadow: 0 0 6px #34d399;
        }

        /* PCB Module Chip Center */
        .pcb-module-body {
          background: linear-gradient(180deg, rgba(6, 78, 59, 0.45) 0%, rgba(4, 40, 30, 0.5) 100%);
          border: 1px solid rgba(16, 185, 129, 0.35);
          border-radius: 6px;
          padding: 5px 3px;
          margin: 3px 0;
          position: relative;
          flex: 1;
          display: flex;
          flex-direction: column;
          justify-content: space-evenly;
          align-items: center;
          gap: 3px;
          overflow: hidden;
          min-width: 0;
          box-shadow: inset 0 1px 3px rgba(110, 231, 183, 0.08);
        }

        .unit-data-group {
          display: flex;
          flex-direction: column;
          align-items: center;
          width: 100%;
          min-width: 0;
        }

        .unit-field-label {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 7px;
          font-weight: 800;
          color: #6ee7b7;
          letter-spacing: 0.5px;
          text-transform: uppercase;
          line-height: 1;
          margin-bottom: 2px;
          opacity: 0.85;
        }

        .pcb-ic-notch {
          width: 65%;
          height: 1px;
          background: linear-gradient(90deg, transparent, rgba(52, 211, 153, 0.35), transparent);
          margin: 1px 0;
        }

        .unit-pass-pill {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 2px;
          background: rgba(16, 185, 129, 0.22);
          border: 1px solid rgba(16, 185, 129, 0.45);
          color: #34d399;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 7.5px;
          font-weight: 800;
          padding: 2px 5px;
          border-radius: 3px;
          letter-spacing: 0.3px;
          line-height: 1;
        }

        .serial-code-text {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11.5px;
          font-weight: 900;
          color: #ffffff;
          letter-spacing: -0.25px;
          white-space: normal;
          overflow-wrap: anywhere;
          word-break: break-all;
          line-height: 1.15;
          text-align: center;
          display: block;
          width: 100%;
          padding: 0 1px;
        }

        .material-code-text {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11px;
          font-weight: 900;
          color: #fbbf24;
          letter-spacing: -0.25px;
          white-space: normal;
          overflow-wrap: anywhere;
          word-break: break-all;
          line-height: 1.15;
          text-align: center;
          display: inline-block;
          max-width: 100%;
          background: rgba(245, 158, 11, 0.15);
          border: 1px solid rgba(245, 158, 11, 0.3);
          border-radius: 3px;
          padding: 2px 4px;
        }

        /* PCB Lower Footer */
        .pocket-footer-occupied {
          display: flex;
          align-items: center;
          justify-content: space-between;
          border-top: 1px solid rgba(16, 185, 129, 0.25);
          padding-top: 3px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 7.5px;
          line-height: 1;
          gap: 1px;
          white-space: nowrap;
          overflow: hidden;
        }

        .footer-tag-stored {
          color: #6ee7b7;
          font-weight: 800;
          letter-spacing: 0.1px;
        }

        .footer-tag-pass {
          color: #34d399;
          font-weight: 800;
          letter-spacing: 0.1px;
        }

        /* PICKED SOCKET STYLES */
        .socket-pocket.picked {
          background: linear-gradient(180deg, #1e1b13 0%, #17130b 100%);
          border: 1.5px solid #d97706;
          box-shadow: 0 2px 8px rgba(217, 119, 6, 0.25), inset 0 1px 2px rgba(251, 191, 36, 0.2);
        }

        .socket-pocket.picked:hover:not(.disabled) {
          border-color: #f59e0b;
          transform: translateY(-1px);
        }

        .slot-badge-picked {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 13px;
          font-weight: 900;
          color: #090d16;
          background: #fbbf24;
          border: 1px solid #fde68a;
          padding: 2px 5px;
          border-radius: 4px;
          letter-spacing: 0.2px;
          line-height: 1.05;
        }

        .status-led-amber {
          width: 6px;
          height: 6px;
          border-radius: 50%;
          background: #fbbf24;
          box-shadow: 0 0 6px #fbbf24;
        }

        .pcb-module-body-picked {
          background: linear-gradient(180deg, rgba(120, 53, 15, 0.45) 0%, rgba(69, 26, 3, 0.45) 100%);
          border: 1px solid rgba(245, 158, 11, 0.35);
          border-radius: 6px;
          padding: 5px 3px;
          margin: 3px 0;
          position: relative;
          flex: 1;
          display: flex;
          flex-direction: column;
          justify-content: space-evenly;
          align-items: center;
          gap: 3px;
          overflow: hidden;
          min-width: 0;
          box-shadow: inset 0 1px 3px rgba(251, 191, 36, 0.08);
        }

        .unit-field-label-picked {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 7px;
          font-weight: 800;
          color: #fde68a;
          letter-spacing: 0.5px;
          text-transform: uppercase;
          line-height: 1;
          margin-bottom: 2px;
          opacity: 0.85;
        }

        .pcb-ic-notch-picked {
          width: 65%;
          height: 1px;
          background: linear-gradient(90deg, transparent, rgba(245, 158, 11, 0.35), transparent);
          margin: 1px 0;
        }

        .unit-picked-pill {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 2px;
          background: rgba(245, 158, 11, 0.22);
          border: 1px solid rgba(245, 158, 11, 0.45);
          color: #fbbf24;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 7.5px;
          font-weight: 800;
          padding: 2px 5px;
          border-radius: 3px;
          letter-spacing: 0.3px;
          line-height: 1;
        }

        .serial-code-text-picked {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11.5px;
          font-weight: 900;
          color: #ffffff;
          letter-spacing: -0.25px;
          white-space: normal;
          overflow-wrap: anywhere;
          word-break: break-all;
          line-height: 1.15;
          text-align: center;
          display: block;
          width: 100%;
          padding: 0 1px;
        }

        .material-code-text-picked {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11px;
          font-weight: 900;
          color: #fbbf24;
          letter-spacing: -0.25px;
          white-space: normal;
          overflow-wrap: anywhere;
          word-break: break-all;
          line-height: 1.15;
          text-align: center;
          display: inline-block;
          max-width: 100%;
          background: rgba(245, 158, 11, 0.15);
          border: 1px solid rgba(245, 158, 11, 0.3);
          border-radius: 3px;
          padding: 2px 4px;
        }

        .pocket-footer-picked {
          display: flex;
          align-items: center;
          justify-content: space-between;
          border-top: 1px solid rgba(245, 158, 11, 0.25);
          padding-top: 3px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 7.5px;
          line-height: 1;
          gap: 1px;
          white-space: nowrap;
          overflow: hidden;
        }

        .footer-tag-picked {
          color: #fde68a;
          font-weight: 800;
          letter-spacing: 0.1px;
        }

        .footer-tag-out {
          color: #fbbf24;
          font-weight: 800;
          letter-spacing: 0.1px;
        }

        /* NEXT EMPTY TARGET SOCKET */
        .socket-pocket.next-target {
          background: linear-gradient(180deg, #0f1c38 0%, #091326 100%);
          border: 1.5px dashed #3b82f6;
          box-shadow: 0 0 12px rgba(59, 130, 246, 0.22),
                      inset 0 0 8px rgba(59, 130, 246, 0.12);
          cursor: pointer;
          animation: pulseBorder 2.5s infinite;
        }

        @keyframes pulseBorder {
          0%, 100% { border-color: #3b82f6; }
          50% { border-color: #60a5fa; box-shadow: 0 0 16px rgba(59, 130, 246, 0.35); }
        }

        .socket-pocket.next-target:hover {
          background: linear-gradient(180deg, #172a54 0%, #0d1e3d 100%);
          border-color: #93c5fd;
          transform: translateY(-1px);
        }

        .slot-badge-target {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 13.5px;
          font-weight: 900;
          color: #ffffff;
          background: #2563eb;
          border: 1px solid #93c5fd;
          padding: 2px 5px;
          border-radius: 4px;
          letter-spacing: 0.2px;
          line-height: 1.05;
        }

        .target-indicator-text {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 8.5px;
          font-weight: 800;
          color: #60a5fa;
          display: flex;
          align-items: center;
          gap: 2px;
        }

        .scan-action-center {
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          padding: 6px 0;
          gap: 4px;
          flex: 1;
        }

        .scan-icon-circle {
          width: 28px;
          height: 28px;
          border-radius: 50%;
          background: rgba(59, 130, 246, 0.2);
          border: 1px solid rgba(59, 130, 246, 0.4);
          color: #93c5fd;
          display: flex;
          align-items: center;
          justify-content: center;
          transition: transform 0.2s ease;
        }

        .socket-pocket.next-target:hover .scan-icon-circle {
          transform: scale(1.1);
          background: rgba(59, 130, 246, 0.35);
          color: #ffffff;
        }

        .scan-action-title {
          font-size: 9.5px;
          font-weight: 700;
          color: #bfdbfe;
        }

        .pocket-footer-target {
          display: flex;
          align-items: center;
          justify-content: space-between;
          border-top: 1px solid rgba(59, 130, 246, 0.3);
          padding-top: 3px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 7.5px;
          color: #93c5fd;
          font-weight: 700;
          line-height: 1;
          white-space: nowrap;
          gap: 1px;
          overflow: hidden;
        }

        /* STANDARD EMPTY SOCKET */
        .socket-pocket.empty-standard {
          background: linear-gradient(180deg, #090e1c 0%, #060914 100%);
          border: 1px solid #1e293b;
          box-shadow: inset 0 2px 4px rgba(0, 0, 0, 0.7);
          cursor: pointer;
        }

        .socket-pocket.empty-standard:hover:not(.disabled) {
          border-color: #475569;
          background: linear-gradient(180deg, #0e162b 0%, #090e1c 100%);
          transform: translateY(-1px);
        }

        .slot-badge-empty {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 13px;
          font-weight: 900;
          color: #e2e8f0;
          background: #1e293b;
          border: 1px solid #475569;
          padding: 2px 5px;
          border-radius: 4px;
          letter-spacing: 0.2px;
          line-height: 1.05;
        }

        .empty-slot-guide {
          display: flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          padding: 6px 0;
          gap: 3px;
          flex: 1;
        }

        .guide-crosshair {
          color: #334155;
          font-size: 18px;
          transition: all 0.2s ease;
        }

        .socket-pocket.empty-standard:hover .guide-crosshair {
          color: #94a3b8;
          transform: scale(1.1);
        }

        .empty-slot-text {
          font-size: 9.5px;
          font-weight: 600;
          color: #475569;
          transition: color 0.2s ease;
        }

        .socket-pocket.empty-standard:hover .empty-slot-text {
          color: #cbd5e1;
        }

        .pocket-footer-empty {
          display: flex;
          align-items: center;
          justify-content: space-between;
          border-top: 1px solid #1e293b;
          padding-top: 3px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 7.5px;
          color: #64748b;
          font-weight: 600;
          line-height: 1;
          white-space: nowrap;
          gap: 1px;
          overflow: hidden;
        }

        /* CURRENTLY ACTIVE SCAN MODAL TARGET */
        .socket-pocket.scanning-active {
          background: linear-gradient(180deg, #1e3a8a 0%, #172554 100%);
          border: 1.5px solid #60a5fa;
          box-shadow: 0 0 16px rgba(96, 165, 250, 0.5), inset 0 0 8px rgba(96, 165, 250, 0.3);
          transform: translateY(-1px);
        }

        /* SELECTED TARGET POCKET (HIGHLIGHTED ON DEMAND) */
        .socket-pocket.pick-target {
          background: linear-gradient(180deg, #a16207 0%, #854d0e 50%, #451a03 100%);
          border: 2.5px solid #ffffff;
          box-shadow: 0 0 0 2px #fde047,
                      0 0 26px rgba(254, 240, 138, 0.92),
                      inset 0 0 14px rgba(255, 255, 255, 0.22);
          transform: translateY(-2px);
          z-index: 3;
          animation: pulsePickTarget 1.8s infinite;
        }

        @keyframes pulsePickTarget {
          0%, 100% {
            border-color: #ffffff;
            box-shadow: 0 0 0 2px #fde047, 0 0 20px rgba(250, 204, 21, 0.75);
          }
          50% {
            border-color: #fef08a;
            box-shadow: 0 0 0 3px #ffffff, 0 0 30px rgba(254, 240, 138, 0.98);
          }
        }

        /* PICK-TO-LIGHT TARGET POCKET (DISTANCE-VISIBLE BEACON) */
        .socket-pocket.fifo-queued {
          background: linear-gradient(180deg, #854d0e 0%, #713f12 48%, #422006 100%);
          border: 2.5px solid #fde047;
          box-shadow: 0 0 18px rgba(250, 204, 21, 0.58),
                      inset 0 0 14px rgba(254, 240, 138, 0.25);
          z-index: 2;
        }

        .socket-pocket.fifo-queued:hover {
          border-color: #fef08a;
          box-shadow: 0 0 24px rgba(253, 224, 71, 0.85),
                      inset 0 0 16px rgba(254, 240, 138, 0.35);
          transform: translateY(-2px);
        }

        /* NON-TARGET OCCUPIED POCKET DIMMED IN PICK MODE */
        .socket-pocket.occupied.pick-dimmed {
          background: linear-gradient(180deg, #070c14 0%, #04080f 100%);
          border: 1px solid #182232;
          box-shadow: none;
          opacity: 0.28;
          filter: saturate(0.25);
        }

        .socket-pocket.occupied.pick-dimmed:hover {
          opacity: 0.88;
          filter: saturate(0.8);
          border-color: #475569;
          box-shadow: 0 0 8px rgba(71, 85, 105, 0.25);
          transform: none;
        }

        .socket-pocket.occupied.pick-dimmed .pcb-edge-contacts {
          opacity: 0.15;
        }

        .socket-pocket.occupied.pick-dimmed .slot-badge-occupied {
          color: #e2e8f0;
          background: #1e293b;
          border-color: #475569;
        }

        .socket-pocket.occupied.pick-dimmed .status-led-green {
          background: #475569;
          box-shadow: none;
        }

        .socket-pocket.occupied.pick-dimmed .pcb-module-body {
          background: #070c14;
          border-color: #1e293b;
          box-shadow: none;
        }

        .socket-pocket.occupied.pick-dimmed .unit-field-label,
        .socket-pocket.occupied.pick-dimmed .footer-tag-stored,
        .socket-pocket.occupied.pick-dimmed .footer-tag-pass {
          color: #64748b;
        }

        .socket-pocket.occupied.pick-dimmed .serial-code-text {
          color: #94a3b8;
        }

        .socket-pocket.occupied.pick-dimmed .material-code-text {
          color: #94a3b8;
          background: #0f172a;
          border-color: #1e293b;
        }

        .socket-pocket.occupied.pick-dimmed .unit-pass-pill {
          color: #64748b;
          background: rgba(30, 41, 59, 0.45);
          border-color: #1e293b;
        }

        /* HOLD SLOT (DISTINCT CRIMSON/RED IN ALL MODES) */
        .socket-pocket.occupied.slot-hold {
          background: linear-gradient(180deg, #3b0a14 0%, #24060d 55%, #160408 100%);
          border: 1.5px solid #ef4444;
          box-shadow: 0 0 12px rgba(239, 68, 68, 0.28),
                      inset 0 1px 0 rgba(252, 165, 165, 0.22),
                      inset 0 -2px 4px rgba(0, 0, 0, 0.8);
        }

        .socket-pocket.occupied.slot-hold:hover {
          border-color: #f87171;
          box-shadow: 0 0 18px rgba(239, 68, 68, 0.45),
                      inset 0 1px 0 rgba(252, 165, 165, 0.35);
          transform: translateY(-1px);
        }

        .socket-pocket.occupied.slot-hold .slot-badge-occupied {
          background: #dc2626;
          border-color: #fca5a5;
          color: #ffffff;
        }

        .socket-pocket.occupied.slot-hold .status-led-green {
          background: #ef4444;
          box-shadow: 0 0 7px #ef4444;
        }

        .socket-pocket.occupied.slot-hold .pcb-module-body {
          background: linear-gradient(180deg, rgba(127, 29, 29, 0.5) 0%, rgba(69, 10, 10, 0.55) 100%);
          border-color: rgba(248, 113, 113, 0.45);
          box-shadow: inset 0 1px 3px rgba(252, 165, 165, 0.1);
        }

        .socket-pocket.occupied.slot-hold .unit-field-label {
          color: #fca5a5;
        }

        .socket-pocket.occupied.slot-hold .pcb-ic-notch {
          background: linear-gradient(90deg, transparent, rgba(248, 113, 113, 0.45), transparent);
        }

        .socket-pocket.occupied.slot-hold .material-code-text {
          color: #fecaca;
          background: rgba(153, 27, 27, 0.5);
          border-color: rgba(248, 113, 113, 0.45);
        }

        .socket-pocket.occupied.slot-hold .pocket-footer-occupied {
          border-top-color: rgba(248, 113, 113, 0.35);
        }

        .socket-pocket.occupied.slot-hold .footer-tag-stored {
          color: #fca5a5;
        }

        /* HOLD SLOT IN PICK MODE */
        .socket-pocket.occupied.pick-hold {
          background: linear-gradient(180deg, #3b0a14 0%, #24060d 55%, #160408 100%);
          border: 1.5px solid #ef4444;
          box-shadow: 0 0 10px rgba(239, 68, 68, 0.25);
          opacity: 0.9;
        }

        .socket-pocket.occupied.pick-hold .pcb-module-body {
          background: rgba(69, 10, 10, 0.35);
          border-color: rgba(239, 68, 68, 0.35);
        }

        .socket-pocket.occupied.pick-hold .material-code-text {
          color: #fca5a5;
          background: rgba(127, 29, 29, 0.35);
          border-color: rgba(239, 68, 68, 0.4);
        }

        /* COMPLETED PICK IN PICK MODE (CALM EMERALD CHECK, NO AMBER) */
        .socket-pocket.picked-done {
          background: linear-gradient(180deg, #061813 0%, #030e0b 100%);
          border: 1.5px dashed rgba(52, 211, 153, 0.45);
          box-shadow: none;
          opacity: 0.55;
        }

        .socket-pocket.picked-done:hover {
          opacity: 0.9;
          border-color: rgba(52, 211, 153, 0.8);
        }

        .socket-pocket.empty-standard.pick-dimmed-empty {
          opacity: 0.65;
          border-color: #1e293b;
        }

        /* PICK TARGET INTERNAL BEACON ELEMENTS */
        .pocket-top-beacon {
          display: flex;
          align-items: center;
          justify-content: center;
          background: linear-gradient(90deg, #fde047 0%, #facc15 100%);
          border: 1.5px solid #fef08a;
          border-radius: 5px;
          padding: 3px 4px;
          gap: 3px;
          box-shadow: 0 2px 8px rgba(250, 204, 21, 0.6);
        }

        .pocket-top-beacon.has-fifo {
          justify-content: space-between;
        }

        .pocket-top-beacon.is-active {
          background: linear-gradient(90deg, #ffffff 0%, #fef08a 100%);
          border-color: #ffffff;
          box-shadow: 0 2px 10px rgba(255, 255, 255, 0.78);
        }

        .beacon-slot-num {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 16px;
          font-weight: 900;
          color: #090d16;
          line-height: 1;
          letter-spacing: -0.3px;
        }

        .beacon-tag {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 8.5px;
          font-weight: 900;
          color: #fde047;
          background: #090d16;
          padding: 2px 4px;
          border-radius: 3px;
          line-height: 1;
          letter-spacing: 0.2px;
        }

        .pcb-module-body-target {
          background: linear-gradient(180deg, rgba(28, 13, 2, 0.88) 0%, rgba(18, 9, 2, 0.94) 100%);
          border: 1.5px solid rgba(253, 224, 71, 0.85);
          border-radius: 6px;
          padding: 5px 3px;
          margin: 3px 0;
          position: relative;
          flex: 1;
          display: flex;
          flex-direction: column;
          justify-content: space-evenly;
          align-items: center;
          gap: 3px;
          overflow: hidden;
          min-width: 0;
          box-shadow: inset 0 0 10px rgba(250, 204, 21, 0.18);
        }

        .unit-pick-beacon-pill {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          width: 92%;
          background: linear-gradient(90deg, #fde047 0%, #facc15 100%);
          color: #090d16;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 9px;
          font-weight: 900;
          padding: 3px 4px;
          border-radius: 3px;
          letter-spacing: 0.5px;
          line-height: 1;
          box-shadow: 0 0 8px rgba(250, 204, 21, 0.65);
        }

        .unit-pick-beacon-pill.is-active {
          background: #ffffff;
          color: #090d16;
          box-shadow: 0 0 10px rgba(255, 255, 255, 0.8);
        }

        .pocket-footer-target-beacon {
          display: flex;
          align-items: center;
          justify-content: center;
          background: #facc15;
          color: #090d16;
          border-radius: 3px;
          padding: 3px 3px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 7.5px;
          font-weight: 900;
          line-height: 1;
          letter-spacing: 0.4px;
          white-space: nowrap;
          overflow: hidden;
        }

        .pocket-footer-target-beacon.is-active {
          background: #ffffff;
        }

        /* LOCKED STATE (IN KARDEX) */
        .socket-pocket.disabled {
          cursor: not-allowed !important;
          opacity: 0.8;
        }

        .socket-pocket.disabled:hover {
          transform: none !important;
          box-shadow: none !important;
        }

        /* Subfooter Tote Lip */
        .tote-bottom-lip {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-top: 8px;
          padding: 6px 12px;
          background: #080d1a;
          border: 1px solid #1e293b;
          border-radius: 8px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 9px;
          color: #64748b;
          flex-shrink: 0;
          flex-wrap: wrap;
          gap: 6px;
        }

        /* Vertical Deck Layout Container */
        .vertical-deck-container {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 10px;
          width: 100%;
          min-width: 680px;
          flex: 1;
        }

        @media (max-width: 768px) {
          .vertical-deck-container {
            grid-template-columns: 1fr;
            min-width: 0;
          }
        }

        .vertical-bank-card {
          background: #040711;
          border: 1.5px solid #1a2234;
          border-radius: 10px;
          padding: 8px;
          box-shadow: inset 0 4px 14px rgba(0, 0, 0, 0.85);
          display: flex;
          flex-direction: column;
          gap: 6px;
        }

        .bank-card-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 6px 8px;
          background: #090f1f;
          border: 1px solid #1e293b;
          border-radius: 7px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        }

        .bank-header-left {
          display: flex;
          align-items: center;
          gap: 6px;
        }

        .bank-dot {
          width: 7px;
          height: 7px;
          border-radius: 50%;
        }

        .bank-dot-1 {
          background: #3b82f6;
          box-shadow: 0 0 6px #3b82f6;
        }

        .bank-dot-2 {
          background: #8b5cf6;
          box-shadow: 0 0 6px #8b5cf6;
        }

        .bank-title-text {
          font-size: 10.5px;
          font-weight: 800;
          color: #e2e8f0;
          letter-spacing: 0.4px;
        }

        .bank-sub-info {
          font-size: 9.5px;
          font-weight: 700;
          color: #94a3b8;
        }

        .vertical-slots-list {
          display: flex;
          flex-direction: column;
          gap: 2px;
          flex: 1;
        }

        /* Individual Vertical Pocket Row */
        .vertical-pocket-row {
          border-radius: 5px;
          min-height: 23px;
          padding: 2px 8px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          position: relative;
          transition: all 0.14s cubic-bezier(0.4, 0, 0.2, 1);
        }

        .vertical-pocket-row.occupied {
          background: linear-gradient(90deg, #091e16 0%, #04140e 65%, #020b08 100%);
          border: 1.5px solid rgba(16, 185, 129, 0.45);
          box-shadow: 0 0 8px rgba(16, 185, 129, 0.1), inset 0 1px 0 rgba(110, 231, 183, 0.15);
        }

        .vertical-pocket-row.occupied:hover {
          border-color: #10b981;
          box-shadow: 0 0 14px rgba(16, 185, 129, 0.22);
          transform: translateY(-1px);
        }

        .vertical-pocket-row.fifo-queued {
          background: linear-gradient(90deg, rgba(234, 179, 8, 0.42) 0%, rgba(161, 98, 7, 0.32) 65%, rgba(66, 32, 6, 0.5) 100%);
          border: 2px solid #fde047;
          box-shadow: 0 0 14px rgba(250, 204, 21, 0.45), inset 6px 0 0 #fde047;
        }

        .vertical-pocket-row.fifo-queued:hover {
          border-color: #fef08a;
          box-shadow: 0 0 20px rgba(253, 224, 71, 0.72), inset 6px 0 0 #fef08a;
          transform: translateY(-1px);
        }

        .vertical-pocket-row.pick-target {
          background: linear-gradient(90deg, rgba(250, 204, 21, 0.55) 0%, rgba(180, 83, 9, 0.45) 70%, rgba(69, 26, 3, 0.55) 100%);
          border: 2px solid #ffffff;
          box-shadow: 0 0 0 2px #fde047, 0 0 20px rgba(254, 240, 138, 0.85), inset 6px 0 0 #ffffff;
        }

        .vertical-pocket-row.occupied.pick-dimmed {
          background: #060b13;
          border: 1px solid #162030;
          box-shadow: none;
          opacity: 0.28;
          filter: saturate(0.25);
        }

        .vertical-pocket-row.occupied.pick-dimmed:hover {
          opacity: 0.88;
          filter: saturate(0.85);
          border-color: #475569;
          box-shadow: none;
          transform: none;
        }

        .vertical-pocket-row.occupied.slot-hold {
          background: linear-gradient(90deg, #3b0a14 0%, #24060d 65%, #160408 100%);
          border: 1.5px solid #ef4444;
          box-shadow: 0 0 10px rgba(239, 68, 68, 0.25), inset 0 1px 0 rgba(252, 165, 165, 0.18);
        }

        .vertical-pocket-row.occupied.slot-hold:hover {
          border-color: #f87171;
          box-shadow: 0 0 14px rgba(239, 68, 68, 0.42);
          transform: translateY(-1px);
        }

        .vertical-pocket-row.occupied.pick-hold {
          background: linear-gradient(90deg, #3b0a14 0%, #24060d 65%, #160408 100%);
          border: 1.5px solid #ef4444;
          box-shadow: 0 0 10px rgba(239, 68, 68, 0.25);
          opacity: 0.9;
        }

        .vertical-pocket-row.picked {
          background: linear-gradient(90deg, #1e1b13 0%, #17130b 100%);
          border: 1.5px solid #d97706;
          box-shadow: 0 0 8px rgba(217, 119, 6, 0.2);
        }

        .vertical-pocket-row.picked:hover:not(.disabled) {
          border-color: #f59e0b;
          transform: translateY(-1px);
        }

        .vertical-pocket-row.picked-done {
          background: linear-gradient(90deg, #061813 0%, #04100d 100%);
          border: 1.5px dashed rgba(52, 211, 153, 0.45);
          box-shadow: none;
          opacity: 0.55;
        }

        .vertical-pocket-row.picked-done:hover {
          opacity: 0.9;
          border-color: rgba(52, 211, 153, 0.8);
        }

        .vertical-pocket-row.scanning-active {
          background: linear-gradient(90deg, #1e3a8a 0%, #172554 100%);
          border: 1.5px solid #60a5fa;
          box-shadow: 0 0 14px rgba(96, 165, 250, 0.45);
          transform: translateY(-1px);
        }

        .vertical-pocket-row.next-target {
          background: linear-gradient(90deg, #0f1c38 0%, #091326 100%);
          border: 1.5px dashed #3b82f6;
          box-shadow: 0 0 10px rgba(59, 130, 246, 0.2);
          animation: pulseBorder 2.5s infinite;
          cursor: pointer;
        }

        .vertical-pocket-row.next-target:hover {
          background: linear-gradient(90deg, #172a54 0%, #0d1e3d 100%);
          border-color: #93c5fd;
          transform: translateY(-1px);
        }

        .vertical-pocket-row.empty-standard {
          background: rgba(10, 15, 29, 0.6);
          border: 1px solid #1a2333;
        }

        .vertical-pocket-row.empty-standard.pick-dimmed-empty {
          opacity: 0.35;
          border-color: #131b2b;
        }

        .vertical-pocket-row.empty-standard:hover:not(.disabled) {
          background: #0f172a;
          border-color: #334155;
          transform: translateY(-1px);
        }

        .vertical-pocket-row.disabled {
          opacity: 0.75;
          cursor: not-allowed !important;
        }

        .v-left-cluster {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 90px;
          flex-shrink: 0;
        }

        .v-pins-strip {
          display: flex;
          flex-direction: column;
          gap: 1.5px;
          opacity: 0.8;
        }

        .v-pin {
          width: 3.5px;
          height: 3.5px;
          background: linear-gradient(180deg, #f59e0b 0%, #d97706 100%);
          border-radius: 1px;
        }

        .v-mid-content {
          display: flex;
          flex-direction: column;
          gap: 2px;
          flex: 1;
          min-width: 0;
        }

        .v-serial-text {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 12px;
          font-weight: 800;
          color: #ffffff;
          white-space: normal;
          overflow-wrap: anywhere;
          word-break: break-all;
          line-height: 1.15;
        }

        .v-model-text {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 11px;
          font-weight: 800;
          color: #fbbf24;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        .v-right-cluster {
          display: flex;
          align-items: center;
          gap: 6px;
          flex-shrink: 0;
        }

        .v-status-badge {
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 9px;
          font-weight: 800;
          padding: 2px 6px;
          border-radius: 4px;
          letter-spacing: 0.3px;
          white-space: nowrap;
        }

        .v-badge-occupied {
          color: #34d399;
          background: rgba(6, 78, 59, 0.6);
          border: 1px solid rgba(16, 185, 129, 0.4);
        }

        .v-badge-picked {
          color: #fbbf24;
          background: rgba(120, 53, 15, 0.6);
          border: 1px solid rgba(245, 158, 11, 0.4);
        }

        .v-badge-active {
          color: #93c5fd;
          background: rgba(30, 58, 138, 0.6);
          border: 1px solid rgba(59, 130, 246, 0.5);
        }

        .v-badge-next {
          color: #60a5fa;
          background: rgba(30, 58, 138, 0.4);
          border: 1px dashed #3b82f6;
        }

        .v-badge-empty {
          color: #64748b;
          background: rgba(15, 23, 42, 0.6);
          border: 1px solid #334155;
        }

        .socket-deck-scroll-wrapper {
          width: 100%;
          overflow-x: auto;
          -webkit-overflow-scrolling: touch;
          scrollbar-width: thin;
          padding-bottom: 4px;
          flex: 1;
          display: flex;
          flex-direction: column;
          min-height: 0;
        }

        .scroll-hint-pill {
          display: none;
          align-items: center;
          justify-content: center;
          gap: 6px;
          background: rgba(37, 99, 235, 0.15);
          color: #93c5fa;
          border: 1px solid rgba(59, 130, 246, 0.3);
          border-radius: 6px;
          padding: 4px 8px;
          font-size: 11px;
          font-weight: 600;
          margin-bottom: 6px;
          text-align: center;
        }

        @media (max-width: 1100px) {
          .socket-deck {
            min-width: 960px !important;
          }
          .scroll-hint-pill {
            display: flex;
          }
        }

        @media (max-width: 768px) {
          .esd-tote-container {
            padding: 6px !important;
            min-height: auto !important;
          }
          .tote-top-lip {
            padding: 6px 8px !important;
          }
          .handle-grip-recess {
            display: none;
          }
        }

        .vertical-banks-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 8px;
          width: 100%;
          flex: 1;
          min-height: 0;
        }

        @media (max-width: 640px) {
          .vertical-banks-grid {
            grid-template-columns: 1fr !important;
            gap: 10px !important;
          }
        }
      `}</style>

      {/* Top Molded Lip with Handle Grips & Spec Information */}
      <div className="tote-top-lip">
        <div className="d-flex align-items-center gap-3">
          <div className="handle-grip-recess" title="Molded Carry Handle Recess" />
          <div className="tote-spec-label">
            <span className="esd-badge">
              <Zap size={11} /> ESD SAFE
            </span>
            <span>
              KARDEX HU-CARRIER // {huId || 'H1'}{binName ? `-${binName}` : ''}
            </span>
          </div>
        </div>

        <div className="tote-telemetry">
          {isPickMode && (
            <span style={{ color: '#fde047', display: 'flex', alignItems: 'center', gap: '5px', fontWeight: 900 }}>
              <span className="indicator-dot" style={{ background: '#fde047', boxShadow: '0 0 8px #facc15' }} />
              {pickTargetCount} TO PICK
            </span>
          )}
          <span
            className="telemetry-loaded"
            style={isPickMode ? { color: '#94a3b8' } : undefined}
          >
            <span
              className="indicator-dot"
              style={{
                background: isPickMode ? '#475569' : '#10b981',
                boxShadow: isPickMode ? 'none' : '0 0 8px #10b981',
              }}
            />
            {occupiedCount - holdCount} LOADED{isPickMode ? '' : ' (PASS)'}
          </span>
          {holdCount > 0 && (
            <span
              style={{
                color: '#fca5a5',
                display: 'flex',
                alignItems: 'center',
                gap: '5px',
                fontWeight: 900,
              }}
              title={`${holdCount} slot(s) currently ON HOLD`}
            >
              <span
                className="indicator-dot"
                style={{ background: '#ef4444', boxShadow: '0 0 8px #ef4444' }}
              />
              {holdCount} HOLD
            </span>
          )}
          {pickedCount > 0 && (
            <span
              style={{
                color: isPickMode ? '#34d399' : '#fbbf24',
                display: 'flex',
                alignItems: 'center',
                gap: '6px',
                fontSize: '11px',
                fontWeight: 800,
              }}
            >
              <span
                className="indicator-dot"
                style={{
                  background: isPickMode ? '#10b981' : '#f59e0b',
                  boxShadow: isPickMode ? '0 0 6px #10b981' : '0 0 8px #f59e0b',
                }}
              />
              {pickedCount} PICKED
            </span>
          )}
          <span className="telemetry-empty">
            <span className="indicator-dot" style={{ background: '#475569' }} />
            {emptyCount} EMPTY
          </span>
          <div className="handle-grip-recess" title="Molded Carry Handle Recess" />
        </div>
      </div>

      {/* Sunken Socket Pocket Deck - Horizontal Matrix Layout (CON_BINC) */}
      {layoutMode === 'horizontal' && (
        <div className="socket-deck-scroll-wrapper">
          <div className="scroll-hint-pill">
            <span>⇄ Swipe or scroll horizontally to view all 15 slots</span>
          </div>
          <div className="socket-deck">
        {horizontalCompartments.map((comp) => {
          const isPicked = isSlotPicked(comp);
          const isOccupied = isSlotOccupied(comp);
          const sessionPicked = isPickMode ? justPickedSlots?.[comp.compartment_number] : undefined;
          const fifoRank = isPickMode && isOccupied ? fifoOrderMap?.[comp.compartment_number] : undefined;
          const isTargetSlot = isOccupied && Boolean(fifoRank);
          const isPickTarget = isPickMode && isOccupied && selectedCompartment === comp.compartment_number;
          const isHold = isOccupied && comp.put?.pick_status === 'HOLD';
          const isHoldSlot = isOccupied && !isTargetSlot && !isPickTarget && isHold;
          const isDimmedNonTarget = isPickMode && isOccupied && !isTargetSlot && !isPickTarget && !isHold;
          const isPickedInPickMode = isPicked && isPickMode;
          const isSelected = !isPickMode && selectedCompartment === comp.compartment_number;
          const isNextTarget = !isOccupied && !isPicked && comp.compartment_number === nextTargetComp;
          const isClickable = !isOccupied && !isPicked && !disabled && !isPickMode && !!onSelectEmpty;

          const isEven = comp.compartment_number % 2 === 0;
          const gridRow = isEven ? 1 : 2;
          const gridCol = Math.ceil(comp.compartment_number / 2);

          let pocketClass = 'socket-pocket';
          if (isPickTarget) {
            pocketClass += ' pick-target';
          } else if (isSelected) {
            pocketClass += ' scanning-active';
          } else if (isTargetSlot) {
            pocketClass += ' fifo-queued';
          } else if (isHoldSlot) {
            pocketClass += isPickMode ? ' occupied slot-hold pick-hold' : ' occupied slot-hold';
          } else if (isDimmedNonTarget) {
            pocketClass += ' occupied pick-dimmed';
          } else if (isOccupied) {
            pocketClass += ' occupied';
          } else if (isPickedInPickMode) {
            pocketClass += ' picked-done';
          } else if (isPicked) {
            pocketClass += ' picked';
          } else if (isNextTarget) {
            pocketClass += ' next-target';
          } else if (isPickMode) {
            pocketClass += ' empty-standard pick-dimmed-empty';
          } else {
            pocketClass += ' empty-standard';
          }

          if (disabled) {
            pocketClass += ' disabled';
          }

          const isOccupiedClickable = isOccupied && !disabled && !!onSelectOccupied;
          const isPickedClickable = isPicked && !disabled && !isPickMode && !!onSelectOccupied;
          const displaySerial = sessionPicked?.serial_number || comp.serial_number || comp.put?.serial_number;
          const displayModel = sessionPicked?.model_number || comp.material_name || comp.put?.model_number;
          const displayHoldReason = comp.put?.hold_reason || null;
          const displayRevision = comp.put?.revision || 'N/A';
          const displayBatch = comp.put?.batch_id || 'N/A';
          const displayFamily = comp.put?.family_text || 'N/A';
          const metaLabel = `Rev: ${displayRevision} | Batch: ${displayBatch} | Family: ${displayFamily}`;

          return (
            <div
              key={comp.id}
              className={pocketClass}
              onClick={() => {
                if (isClickable && onSelectEmpty) {
                  onSelectEmpty(comp.compartment_number);
                } else if (isOccupiedClickable && onSelectOccupied) {
                  onSelectOccupied(comp);
                } else if (isPickedClickable && onSelectOccupied) {
                  onSelectOccupied(comp);
                }
              }}
              style={{
                gridRow: `${gridRow} / span 1`,
                gridColumn: `${gridCol} / span 1`,
                cursor:
                  isClickable ||
                  (isOccupiedClickable && (!isPickMode || enforceOrder || Boolean(fifoRank))) ||
                  isPickedClickable
                    ? 'pointer'
                    : 'default',
              }}
              title={
                isPicked
                  ? `Pocket #${comp.compartment_number} | PICKED | Serial: ${displaySerial || 'N/A'} | Model: ${displayModel || 'N/A'} | ${metaLabel}`
                  : isPickTarget
                    ? `Pocket #${comp.compartment_number} | ${enforceOrder && fifoRank ? `FIFO #${fifoRank}` : 'SELECTED'} TARGET TO PICK | Serial: ${displaySerial || 'N/A'} | ${metaLabel}`
                    : isOccupied
                      ? `Pocket #${comp.compartment_number} | ${isHold ? `ON HOLD${displayHoldReason ? ` (${displayHoldReason})` : ''} | ` : fifoRank ? 'ALLOCATED PICK TARGET | ' : 'LOADED | '}Serial: ${displaySerial || 'N/A'} | Model: ${displayModel || 'N/A'} | ${metaLabel}${isOccupiedClickable && (!isPickMode || enforceOrder || Boolean(fifoRank)) ? (isPickMode ? ' (Click to select for pick)' : ' (Click to inspect)') : ''}`
                      : disabled || isPickMode
                        ? `Pocket #${comp.compartment_number} (Empty)`
                        : isNextTarget
                          ? `Pocket #${comp.compartment_number} [NEXT SCAN TARGET] - Click to scan`
                          : `Pocket #${comp.compartment_number} - Click to scan`
              }
            >
              {/* === PICKED: PCB ADAPTER CARD VALIDATED AND PICKED === */}
              {isPicked && (
                <>
                  <div className="pocket-top-group">
                    <div className="pcb-edge-contacts" style={{ opacity: isPickedInPickMode ? 0.2 : 0.5 }}>
                      <div className="pcb-pin" style={{ background: '#94a3b8' }} />
                      <div className="pcb-pin" style={{ background: '#94a3b8' }} />
                      <div className="pcb-pin" style={{ background: '#94a3b8' }} />
                      <div className="pcb-pin" style={{ background: '#94a3b8' }} />
                    </div>

                    <div className="pocket-header">
                      <span
                        className="slot-badge-picked"
                        style={
                          isPickedInPickMode
                            ? {
                                color: '#6ee7b7',
                                background: 'rgba(6, 78, 59, 0.4)',
                                borderColor: 'rgba(52, 211, 153, 0.35)',
                              }
                            : undefined
                        }
                      >
                        #{comp.compartment_number < 10 ? `0${comp.compartment_number}` : comp.compartment_number}
                      </span>
                      <div
                        className={isPickedInPickMode ? 'status-led-green' : 'status-led-amber'}
                        style={isPickedInPickMode ? { opacity: 0.7 } : undefined}
                        title="Pick Completed"
                      />
                    </div>
                  </div>

                  <div
                    className={isPickedInPickMode ? 'pcb-module-body' : 'pcb-module-body-picked'}
                    style={
                      isPickedInPickMode
                        ? { background: 'rgba(6, 78, 59, 0.16)', borderColor: 'rgba(52, 211, 153, 0.28)' }
                        : undefined
                    }
                    title={`Picked Serial: ${displaySerial || 'N/A'}\nModel: ${displayModel || 'N/A'}\n${metaLabel}`}
                  >
                    <div className="unit-data-group">
                      <span className={isPickedInPickMode ? 'unit-field-label' : 'unit-field-label-picked'}>SERIAL</span>
                      <span
                        className="serial-code-text-picked"
                        style={isPickedInPickMode ? { color: '#cbd5e1' } : undefined}
                        title={displaySerial || ''}
                      >
                        ✓ {displaySerial || 'PICKED'}
                      </span>
                    </div>

                    <div className={isPickedInPickMode ? 'pcb-ic-notch' : 'pcb-ic-notch-picked'} />

                    <div className="unit-data-group">
                      <span className={isPickedInPickMode ? 'unit-field-label' : 'unit-field-label-picked'}>MODEL</span>
                      <span
                        className="material-code-text-picked"
                        style={
                          isPickedInPickMode
                            ? {
                                color: '#6ee7b7',
                                background: 'rgba(6, 78, 59, 0.35)',
                                borderColor: 'rgba(52, 211, 153, 0.3)',
                              }
                            : undefined
                        }
                        title={displayModel || ''}
                      >
                        {displayModel || 'N/A'}
                      </span>
                    </div>

                    <div
                      className="unit-picked-pill"
                      style={
                        isPickedInPickMode
                          ? {
                              background: 'rgba(16, 185, 129, 0.18)',
                              borderColor: 'rgba(52, 211, 153, 0.45)',
                              color: '#34d399',
                            }
                          : undefined
                      }
                    >
                      <span>OUT ✓</span>
                    </div>
                  </div>

                  <div
                    className={isPickedInPickMode ? 'pocket-footer-occupied' : 'pocket-footer-picked'}
                  >
                    <span className={isPickedInPickMode ? 'footer-tag-stored' : 'footer-tag-picked'}>PICKED</span>
                    <span className={isPickedInPickMode ? 'footer-tag-pass' : 'footer-tag-out'}>OUT</span>
                  </div>
                </>
              )}

              {/* === OCCUPIED: SEATED PCB ADAPTER CARD === */}
              {isOccupied && (
                <>
                  <div className="pocket-top-group">
                    {/* Simulated Gold PCB Pin Contacts */}
                    <div className="pcb-edge-contacts">
                      <div className="pcb-pin" style={isTargetSlot || isPickTarget ? { background: '#fde047' } : undefined} />
                      <div className="pcb-pin" style={isTargetSlot || isPickTarget ? { background: '#fde047' } : undefined} />
                      <div className="pcb-pin" style={isTargetSlot || isPickTarget ? { background: '#fde047' } : undefined} />
                      <div className="pcb-pin" style={isTargetSlot || isPickTarget ? { background: '#fde047' } : undefined} />
                    </div>

                    {isTargetSlot || isPickTarget ? (
                      <div className={`pocket-top-beacon ${isPickTarget ? 'is-active' : ''} ${enforceOrder && fifoRank ? 'has-fifo' : ''}`}>
                        <span className="beacon-slot-num">
                          #{comp.compartment_number < 10 ? `0${comp.compartment_number}` : comp.compartment_number}
                        </span>
                        {enforceOrder && fifoRank && (
                          <span className="beacon-tag">{`F${fifoRank}`}</span>
                        )}
                      </div>
                    ) : (
                      <div className="pocket-header">
                        <span className="slot-badge-occupied">
                          #{comp.compartment_number < 10 ? `0${comp.compartment_number}` : comp.compartment_number}
                        </span>
                        <div
                          className="status-led-green"
                          style={isHold ? { background: '#ef4444', boxShadow: '0 0 6px #ef4444' } : undefined}
                          title={isHold ? `Serial ON HOLD${displayHoldReason ? `: ${displayHoldReason}` : ''}` : 'Module Seated - PASS & STORED'}
                        />
                      </div>
                    )}
                  </div>

                  <div
                    className={isTargetSlot || isPickTarget ? 'pcb-module-body-target' : 'pcb-module-body'}
                    title={`Serial: ${displaySerial || 'N/A'}\nModel: ${displayModel || 'N/A'}\n${metaLabel}\nStatus: ${isPickTarget ? (enforceOrder && fifoRank ? `FIFO #${fifoRank} TARGET` : 'SELECTED TARGET') : isTargetSlot ? 'ALLOCATED PICK TARGET' : isHold ? `ON HOLD${displayHoldReason ? ` — ${displayHoldReason}` : ''}` : 'PASS & STORED'}`}
                  >
                    <div className="unit-data-group">
                      <span className={isTargetSlot || isPickTarget ? 'unit-field-label-picked' : 'unit-field-label'}>
                        SERIAL
                      </span>
                      <span className="serial-code-text" title={displaySerial || ''}>
                        {displaySerial || 'SEATED'}
                      </span>
                    </div>

                    <div className={isTargetSlot || isPickTarget ? 'pcb-ic-notch-picked' : 'pcb-ic-notch'} />

                    <div className="unit-data-group">
                      <span className={isTargetSlot || isPickTarget ? 'unit-field-label-picked' : 'unit-field-label'}>
                        MODEL
                      </span>
                      <span className="material-code-text" title={displayModel || ''}>
                        {displayModel || 'N/A'}
                      </span>
                    </div>

                    {(isTargetSlot || isPickTarget) && isHold && (
                      <div
                        className="unit-pass-pill"
                        style={{
                          background: 'rgba(220, 38, 38, 0.7)',
                          borderColor: '#fca5a5',
                          color: '#ffffff',
                        }}
                        title={displayHoldReason || 'On Hold'}
                      >
                        <span>ON HOLD</span>
                      </div>
                    )}

                    {!(isTargetSlot || isPickTarget) && (
                      <div
                        className="unit-pass-pill"
                        style={
                          isHold
                            ? { background: 'rgba(220, 38, 38, 0.35)', borderColor: 'rgba(248, 113, 113, 0.65)', color: '#fecaca' }
                            : undefined
                        }
                      >
                        {!isHold && <Check size={8} strokeWidth={3} />}
                        <span>{isHold ? 'HOLD' : 'PASS'}</span>
                      </div>
                    )}
                  </div>

                  {isTargetSlot || isPickTarget ? (
                    <div className={`pocket-footer-target-beacon ${isPickTarget ? 'is-active' : ''}`}>
                      <span>
                        {enforceOrder && fifoRank
                          ? `FIFO #${fifoRank}`
                          : 'PICK NOW'}
                      </span>
                    </div>
                  ) : (
                    <div className="pocket-footer-occupied">
                      <span className="footer-tag-stored">STORED</span>
                      <span
                        className="footer-tag-pass"
                        style={isHold ? { color: '#fca5a5' } : undefined}
                      >
                        {isHold ? 'HOLD' : 'PASS'}
                      </span>
                    </div>
                  )}
                </>
              )}

              {/* === SCANNING ACTIVE MODAL STATE (PUT) === */}
              {!isOccupied && !isPicked && isSelected && (
                <>
                  <div className="pocket-header">
                    <span className="slot-badge-target">
                      #{comp.compartment_number < 10 ? `0${comp.compartment_number}` : comp.compartment_number}
                    </span>
                    <Radio size={11} className="text-light" />
                  </div>
                  <div className="scan-action-center">
                    <div className="scan-icon-circle">
                      <Cpu size={11} />
                    </div>
                    <span className="scan-action-title">Scanning...</span>
                  </div>
                  <div className="pocket-footer-target">
                    <span>SCAN</span>
                    <span>ACTIVE</span>
                  </div>
                </>
              )}

              {/* === NEXT EMPTY TARGET IN LINE (PUT) === */}
              {!isOccupied && !isPicked && !isSelected && isNextTarget && (
                <>
                  <div className="pocket-header">
                    <span className="slot-badge-target">
                      #{comp.compartment_number < 10 ? `0${comp.compartment_number}` : comp.compartment_number}
                    </span>
                    <span className="target-indicator-text">
                      <Zap size={8} /> NEXT
                    </span>
                  </div>

                  <div className="scan-action-center">
                    <div className="scan-icon-circle">
                      <Plus size={11} />
                    </div>
                    <span className="scan-action-title">Click</span>
                  </div>

                  <div className="pocket-footer-target">
                    <span>NEXT</span>
                    <span>SLOT</span>
                  </div>
                </>
              )}

              {/* === STANDARD EMPTY SOCKET === */}
              {!isOccupied && !isPicked && !isSelected && !isNextTarget && (
                <>
                  <div className="pocket-header">
                    <span className="slot-badge-empty">
                      #{comp.compartment_number < 10 ? `0${comp.compartment_number}` : comp.compartment_number}
                    </span>
                    {disabled || isPickMode ? (
                      <Lock size={12} className="text-muted" />
                    ) : (
                      <Plus size={12} className="text-muted" />
                    )}
                  </div>

                  <div className="empty-slot-guide">
                    {!isPickMode && <div className="guide-crosshair">+</div>}
                    <span className="empty-slot-text">
                      {isPickMode ? 'Empty' : disabled ? 'Locked' : 'Scan Unit'}
                    </span>
                  </div>

                  <div className="pocket-footer-empty">
                    <span>OPEN</span>
                    <span>EMPTY</span>
                  </div>
                </>
              )}
            </div>
          );
        })}
          </div>
        </div>
      )}

      {/* Vertical Deck Layout - Side Bin Vertical (CON_BIND) */}
      {layoutMode === 'vertical' && (
        <div className="vertical-banks-grid">
          {/* Side Bank 1: Slots 1 to 15 */}
          <div
            style={{
              background: '#040711',
              border: '1.5px solid #1a2234',
              borderRadius: '8px',
              padding: '4px 5px',
              boxShadow: 'inset 0 4px 14px rgba(0, 0, 0, 0.85)',
              display: 'flex',
              flexDirection: 'column',
              gap: '3px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '3px 8px',
                background: '#090f1f',
                border: '1px solid #1e293b',
                borderRadius: '5px',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                marginBottom: '1px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#3b82f6', boxShadow: '0 0 5px #3b82f6' }} />
                <span style={{ fontSize: '10px', fontWeight: 800, color: '#e2e8f0', letterSpacing: '0.3px' }}>
                  VERTICAL BANK 1 • SLOTS 01 – 15
                </span>
              </div>
              <span style={{ fontSize: '9px', fontWeight: 700, color: '#94a3b8' }}>
                {bank1Occupied}/15 LOADED
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', flex: 1 }}>
              {bank1Comps.map(renderVerticalPocket)}
            </div>
          </div>

          {/* Side Bank 2: Slots 16 to 30 */}
          <div
            style={{
              background: '#040711',
              border: '1.5px solid #1a2234',
              borderRadius: '8px',
              padding: '4px 5px',
              boxShadow: 'inset 0 4px 14px rgba(0, 0, 0, 0.85)',
              display: 'flex',
              flexDirection: 'column',
              gap: '3px',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: '3px 8px',
                background: '#090f1f',
                border: '1px solid #1e293b',
                borderRadius: '5px',
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
                marginBottom: '1px',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: '5px' }}>
                <span style={{ width: '6px', height: '6px', borderRadius: '50%', background: '#8b5cf6', boxShadow: '0 0 5px #8b5cf6' }} />
                <span style={{ fontSize: '10px', fontWeight: 800, color: '#e2e8f0', letterSpacing: '0.3px' }}>
                  VERTICAL BANK 2 • SLOTS 16 – 30
                </span>
              </div>
              <span style={{ fontSize: '9px', fontWeight: 700, color: '#94a3b8' }}>
                {bank2Occupied}/15 LOADED
              </span>
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', flex: 1 }}>
              {bank2Comps.map(renderVerticalPocket)}
            </div>
          </div>
        </div>
      )}

      {/* Bottom Lip Molded Specification */}
      <div className="tote-bottom-lip">
        <span>SPEC: HIGH-IMPACT CONDUCTIVE POLYPROPYLENE (ESD SURFACE RESISTIVITY: 10^4 - 10^9 Ω)</span>
        <span>
          LAYOUT:{' '}
          {layoutMode === 'vertical'
            ? `2 VERTICAL BANKS × 15 SLOTS (${sortedCompartments.length} POCKET MATRIX) • PPS: ${binName || 'CON_BIND'}`
            : `2 ROWS × 15 SLOTS (${sortedCompartments.length} POCKET MATRIX) • PPS: ${binName || 'CON_BINC'}`}
        </span>
      </div>
    </div>
  );
};
