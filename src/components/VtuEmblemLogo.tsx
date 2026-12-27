import React from 'react';

interface VtuEmblemLogoProps {
  size?: 'sm' | 'md' | 'lg' | 'hero';
  className?: string;
  priority?: boolean;
}

const SIZE_CLASSES: Record<NonNullable<VtuEmblemLogoProps['size']>, string> = {
  sm: 'w-9 h-9 rounded p-0.5 border border-[#E3D2B4]',
  md: 'w-20 h-24 rounded p-1 border border-[#E3D2B4]',
  lg: 'w-24 h-28 rounded p-1.5 border border-[#DF6A24]',
  hero: 'w-52 sm:w-64 aspect-[410/487] rounded-md p-2 border border-[#E3D2B4]',
};

export const VTU_LOGO_SRC = '/assets/aistudio/images_efb1589f.jpeg';
export const VTU_LOGO_WEBP_SRC = '/assets/aistudio/images_efb1589f.webp';

export const VtuEmblemLogo: React.FC<VtuEmblemLogoProps> = ({
  size = 'md',
  className = '',
  priority = false,
}) => {
  return (
    <div
      className={`inline-flex items-center justify-center bg-[#FFFDF8] overflow-hidden shrink-0 select-none ${SIZE_CLASSES[size]} ${className}`}
    >
      <picture className="w-full h-full flex items-center justify-center">
        <source srcSet={VTU_LOGO_WEBP_SRC} type="image/webp" />
        <img
          src={VTU_LOGO_SRC}
          alt="Visvesvaraya Technological University emblem"
          width={410}
          height={487}
          decoding={priority ? 'sync' : 'async'}
          loading={priority ? 'eager' : 'lazy'}
          fetchPriority={priority ? 'high' : 'auto'}
          referrerPolicy="no-referrer"
          className="w-full h-full object-contain"
        />
      </picture>
    </div>
  );
};
