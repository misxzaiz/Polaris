import { useEffect, useState } from 'react';

function readLandscape(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth > window.innerHeight;
}

export function useLandscape(): boolean {
  const [landscape, setLandscape] = useState(readLandscape);

  useEffect(() => {
    const update = (): void => setLandscape(readLandscape());
    update();
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
    };
  }, []);

  return landscape;
}
