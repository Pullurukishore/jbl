'use client';

import React from 'react';
import Link from 'next/link';
import { FileBarChart, Clock } from 'lucide-react';

interface ReportsTabBarProps {
  activeTab: 'aging' | 'hourly';
}

export const ReportsTabBar: React.FC<ReportsTabBarProps> = ({ activeTab }) => {
  return (
    <nav className="reports-tabs-bar" aria-label="Reports Navigation">
      <style jsx>{`
        .reports-tabs-bar {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          background: #f1f5f9;
          border: 1px solid #e2e8f0;
          border-radius: 10px;
          padding: 4px;
          margin-bottom: 1rem;
          flex-wrap: wrap;
        }

        :global(a.reports-tab-link) {
          display: inline-flex !important;
          align-items: center !important;
          gap: 7px !important;
          padding: 7px 14px !important;
          border-radius: 7px !important;
          font-size: 0.82rem !important;
          font-weight: 700 !important;
          color: #64748b !important;
          text-decoration: none !important;
          transition: all 0.16s ease !important;
          border: 1px solid transparent !important;
          white-space: nowrap !important;
        }

        :global(a.reports-tab-link:hover) {
          color: #0f172a !important;
          background: rgba(255, 255, 255, 0.8) !important;
        }

        :global(a.reports-tab-link.active) {
          background: #ffffff !important;
          color: #2563eb !important;
          border-color: #dbeafe !important;
          box-shadow: 0 1px 3px rgba(15, 23, 42, 0.08) !important;
        }
      `}</style>

      <Link
        href="/app/reports"
        className={`reports-tab-link ${activeTab === 'aging' ? 'active' : ''}`}
      >
        <FileBarChart size={15} />
        <span>Inventory Aging</span>
      </Link>

      <Link
        href="/app/reports/hourly"
        className={`reports-tab-link ${activeTab === 'hourly' ? 'active' : ''}`}
      >
        <Clock size={15} />
        <span>Hourly Report</span>
      </Link>
    </nav>
  );
};
