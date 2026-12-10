import { useEffect, useState } from 'react';

interface ResourceImageProps {
  /** Signed thumbnail URL from the API, or null when no preview exists yet */
  imageUrl: string | null;
}

export default function ResourceImage({ imageUrl }: ResourceImageProps) {
  const [failed, setFailed] = useState(false);

  // Reset the error state whenever a new URL arrives (e.g. after refetch)
  useEffect(() => {
    setFailed(false);
  }, [imageUrl]);

  if (!imageUrl || failed) {
    return (
      <div className="absolute inset-0 flex items-center justify-center text-muted text-md font-bold">
        <span className="opacity-60">No preview</span>
      </div>
    );
  }

  return (
    <img
      src={imageUrl}
      alt="Resource preview"
      width={600}
      height={240}
      onError={() => setFailed(true)}
      className="absolute inset-0 w-full h-fit object-cover transition-transform duration-300 ease-out group-hover:scale-[1.02]"
      loading="lazy"
      decoding="async"
      fetchPriority="low"
      style={{
        imageRendering: '-webkit-optimize-contrast',
        WebkitImageRendering: '-webkit-optimize-contrast',
        filter: 'contrast(1.04) saturate(1.05)',
      } as React.CSSProperties}
    />
  );
}
