'use client';

import React, { Suspense, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  PickBinLayoutWorkspace,
  BinTargetConfig,
} from '@/components/pick/PickBinLayoutWorkspace';
import { Loader } from '@/components/shared/Loader';
import {
  MAX_OPEN_LAYOUT_BINS,
  isLayoutBinId,
  loadPickWorkstationSession,
} from '@/lib/pickSession';

function PickBatchContent() {
  const searchParams = useSearchParams();
  const rawBinsParam = searchParams.get('bins') || '';
  const modelParam = (searchParams.get('model') || '').trim();
  const activeParam = (searchParams.get('active') || '').trim();

  const urlBinIds = useMemo(() => {
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const part of rawBinsParam.split(',')) {
      const clean = part.trim();
      if (!isLayoutBinId(clean) || seen.has(clean)) continue;
      seen.add(clean);
      unique.push(clean);
      if (unique.length >= MAX_OPEN_LAYOUT_BINS) break;
    }
    return unique;
  }, [rawBinsParam]);

  const [resolvedBins, setResolvedBins] = useState<BinTargetConfig[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;
      const session = loadPickWorkstationSession();
      const targetIds =
        urlBinIds.length > 0
          ? urlBinIds
          : (session?.selectedBinHuIds || [])
              .filter(isLayoutBinId)
              .slice(0, MAX_OPEN_LAYOUT_BINS);

      const configs: BinTargetConfig[] = targetIds.map((huId) => {
        const planBinIndex =
          session?.pickPlan.bins.findIndex((b) => b.hu_id === huId) ?? -1;
        const planBin =
          planBinIndex >= 0 ? session?.pickPlan.bins[planBinIndex] : undefined;
        const savedAlloc = session?.batchAllocations?.[huId];
        const pickedSet = new Set(
          (session?.partialPickedSerialsByBin?.[huId] || []).map((s) =>
            s.toUpperCase()
          )
        );

        const rawSerials =
          savedAlloc?.serials ??
          planBin?.serials ??
          undefined;

        const remainingSerials = rawSerials
          ? rawSerials.filter((sn) => !pickedSet.has(sn.toUpperCase()))
          : undefined;

        return {
          huId,
          modelFilter:
            modelParam || session?.pickPlan.resolvedModelNumber || undefined,
          requestedQty:
            remainingSerials !== undefined
              ? remainingSerials.length
              : savedAlloc?.qty ?? planBin?.qty ?? 0,
          allocatedSerials: remainingSerials,
          fifoRank:
            savedAlloc?.fifoRank ??
            (planBinIndex >= 0 ? planBinIndex + 1 : undefined),
          vlmName: planBin?.vlm_name ?? null,
          locationCode: planBin?.location_code ?? null,
        };
      });

      setResolvedBins(configs);
    });

    return () => {
      cancelled = true;
    };
  }, [urlBinIds, modelParam]);

  if (resolvedBins === null) {
    return <Loader message="Preparing selected bin layouts..." />;
  }

  return (
    <PickBinLayoutWorkspace
      bins={resolvedBins}
      initialActiveHuId={activeParam || resolvedBins[0]?.huId}
      isBatchMode={true}
    />
  );
}

export default function PickBatchLayoutPage() {
  return (
    <Suspense fallback={<Loader message="Loading multi-bin pick layout..." />}>
      <PickBatchContent />
    </Suspense>
  );
}
