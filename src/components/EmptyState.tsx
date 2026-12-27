import React from 'react';
import { Inbox } from 'lucide-react';

interface EmptyStateProps {
  title: string;
  description: string;
  actionLabel?: string;
  onAction?: () => void;
  icon?: React.ReactNode;
}

/**
 * Clean reusable empty state explaining what belongs in a section
 * with one optional relevant action (never uses dummy data).
 */
export const EmptyState: React.FC<EmptyStateProps> = ({
  title,
  description,
  actionLabel,
  onAction,
  icon,
}) => (
  <div className="flex flex-col items-center justify-center text-center rounded-md border border-dashed border-[#E3D2B4] bg-[#FFFDF8] px-5 py-8 space-y-3">
    <div className="w-10 h-10 rounded-full bg-[#FAF3E3] border border-[#E3D2B4] flex items-center justify-center text-[#165B33]">
      {icon || <Inbox className="w-5 h-5" />}
    </div>
    <div className="space-y-1 max-w-md">
      <h3 className="text-sm font-semibold text-[#241710]">{title}</h3>
      <p className="text-xs text-[#6B5A4C] leading-relaxed">{description}</p>
    </div>
    {actionLabel && onAction && (
      <button
        type="button"
        onClick={onAction}
        className="inline-flex items-center justify-center rounded bg-[#165B33] px-4 py-2 text-xs font-medium text-white hover:bg-[#104526] transition-colors cursor-pointer"
      >
        {actionLabel}
      </button>
    )}
  </div>
);
