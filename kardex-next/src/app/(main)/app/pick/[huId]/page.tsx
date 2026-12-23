'use client';

import React, { useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';
import {
  PickBinLayoutWorkspace,
  BinTargetConfig,
} from '@/components/pick/PickBinLayoutWorkspace';
import { Loader } from '@/components/shared/Loader';
import { loadPickWorkstationSession } from '@/lib/pickSession';

interface PickBinLayoutPageProps {
  params: Promise<{ huId: string }>;
}

export default function PickBinLayoutPage({ params }: PickBinLayoutPageProps) {
  const { huId } = React.use(params);
  const decodedHuId = decodeURIComponent(huId);
  const searchParams = useSearchParams();
  const initialModelFilter = (searchParams.get('model') || '').trim();
  const rawQtyParam = parseInt(searchParams.get('qty') || '0', 10);
  const requestedQty = Number.isFinite(rawQtyParam) && rawQtyParam > 0 ? rawQtyParam : 0;

  const [bins, setBins] = useState<BinTargetConfig[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.resolve().then(() => {
      if (cancelled) return;
      const session = loadPickWorkstationSession();
      const planBinIndex =
        session?.pickPlan.bins.findIndex((b) => b.hu_id === decodedHuId) ?? -1;
      const planBin =
        planBinIndex >= 0 ? session?.pickPlan.bins[planBinIndex] : undefined;

      const modelMatchesSession =
        !initialModelFilter ||
        !session?.pickPlan.resolvedModelNumber ||
        session.pickPlan.resolvedModelNumber.toUpperCase() ===
          initialModelFilter.toUpperCase();

      let allocatedSerials: string[] | undefined;
      if (planBin && modelMatchesSession) {
        const pickedSet = new Set(
          (session?.partialPickedSerialsByBin?.[decodedHuId] || []).map((s) =>
            s.toUpperCase()
          )
        );
        const remaining = planBin.serials.filter(
          (sn) => !pickedSet.has(sn.toUpperCase())
        );
        if (remaining.length > 0) {
          allocatedSerials = remaining;
        }
      }

      setBins([
        {
          huId: decodedHuId,
          modelFilter: initialModelFilter || undefined,
          requestedQty: allocatedSerials ? allocatedSerials.length : requestedQty,
          allocatedSerials,
          fifoRank: planBinIndex >= 0 ? planBinIndex + 1 : undefined,
          vlmName: planBin?.vlm_name ?? null,
          locationCode: planBin?.location_code ?? null,
        },
      ]);
    });

    return () => {
      cancelled = true;
    };
  }, [decodedHuId, initialModelFilter, requestedQty]);

  if (bins === null) {
    return <Loader message={`Loading bin ${decodedHuId} for Pick...`} />;
  }

  return (
    <PickBinLayoutWorkspace
      bins={bins}
      initialActiveHuId={decodedHuId}
      isBatchMode={false}
    />
  );
}
