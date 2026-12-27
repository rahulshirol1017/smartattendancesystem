import React from 'react';

/**
 * Structural Skeleton Loaders matching VTU academic portal layout
 * to prevent blank screens and Cumulative Layout Shift during loading.
 */
export const DashboardSkeleton: React.FC = () => (
  <div
    className="min-h-screen bg-[#FAF3E3] flex"
    role="status"
    aria-label="Loading VTU Smart Attendance portal"
  >
    {/* Sidebar placeholder on desktop */}
    <aside className="hidden lg:flex w-64 shrink-0 flex-col border-r border-[#E3D2B4] bg-[#FFFDF8] p-4 space-y-4">
      <div className="flex items-center gap-3 pb-3 border-b border-[#E3D2B4]/70">
        <div className="w-9 h-9 rounded bg-[#E3D2B4]/60 animate-pulse shrink-0" />
        <div className="space-y-1.5 flex-1">
          <div className="h-3.5 w-24 rounded bg-[#E3D2B4]/70 animate-pulse" />
          <div className="h-2.5 w-16 rounded bg-[#E3D2B4]/50 animate-pulse" />
        </div>
      </div>
      {[1, 2, 3, 4, 5, 6].map((i) => (
        <div key={i} className="h-9 w-full rounded bg-[#FAF3E3] animate-pulse" />
      ))}
    </aside>

    {/* Main content skeleton */}
    <div className="flex-1 min-w-0 p-4 sm:p-6 lg:p-8 space-y-6">
      <div className="flex items-center justify-between gap-4 border-b border-[#E3D2B4]/70 pb-4">
        <div className="space-y-2">
          <div className="h-6 w-52 sm:w-72 rounded bg-[#E3D2B4]/70 animate-pulse" />
          <div className="h-3.5 w-40 sm:w-60 rounded bg-[#E3D2B4]/50 animate-pulse" />
        </div>
        <div className="h-9 w-24 rounded bg-[#E3D2B4]/60 animate-pulse shrink-0" />
      </div>

      {/* KPI Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        {[1, 2, 3, 4].map((i) => (
          <div key={i} className="rounded-md border border-[#E3D2B4] bg-white p-4 space-y-2.5">
            <div className="h-3 w-20 rounded bg-[#E3D2B4]/60 animate-pulse" />
            <div className="h-7 w-16 rounded bg-[#FAF3E3] animate-pulse" />
            <div className="h-2.5 w-28 rounded bg-[#E3D2B4]/40 animate-pulse" />
          </div>
        ))}
      </div>

      {/* Table skeleton */}
      <div className="rounded-md border border-[#E3D2B4] bg-white p-4 sm:p-5 space-y-3">
        <div className="h-4 w-44 rounded bg-[#E3D2B4]/70 animate-pulse" />
        {[1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="h-10 w-full rounded bg-[#FAF3E3]/80 animate-pulse" />
        ))}
      </div>
    </div>
  </div>
);

export const TableSkeleton: React.FC<{ rows?: number }> = ({ rows = 5 }) => (
  <div className="space-y-2.5 py-2" role="status" aria-label="Loading records">
    {Array.from({ length: rows }).map((_, idx) => (
      <div
        key={idx}
        className="h-10 w-full rounded border border-[#E3D2B4]/40 bg-[#FAF3E3]/70 animate-pulse"
      />
    ))}
  </div>
);
