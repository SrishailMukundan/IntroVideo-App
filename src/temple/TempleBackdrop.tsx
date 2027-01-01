import React, { useEffect, useRef, useState } from 'react';

const TEMPLE_ASSETS = '/assets/temple';

export type TempleStation = 'gate' | 'languages' | 'guides' | 'verses' | 'stories' | 'sanctum';

interface TempleWorld {
  goTo: (station: TempleStation, options?: { ms?: number }) => Promise<void>;
  setPace: (pace: 'full' | 'gentle' | 'rest') => void;
}

interface TempleBackdropProps {
  station: TempleStation;
  /** Full motion at the entrance, gentler behind work pages, still while a live video stream is open. */
  pace: 'full' | 'gentle' | 'rest';
}

/** The same animated temple as the hologram and kiosk. Changing station walks the camera there. */
export const TempleBackdrop: React.FC<TempleBackdropProps> = ({ station, pace }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const worldRef = useRef<TempleWorld | null>(null);
  const latest = useRef({ station, pace });
  const [status, setStatus] = useState<'loading' | 'ready' | 'flat'>('loading');
  latest.current = { station, pace };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let active = true;
    const startStation = latest.current.station;
    const moduleUrl = `${TEMPLE_ASSETS}/world.js`;
    void (async () => {
      try {
        const { createWorld } = await import(/* @vite-ignore */ moduleUrl);
        const world: TempleWorld = await createWorld(canvas, {
          station: startStation,
          base: TEMPLE_ASSETS,
          still: window.matchMedia('(prefers-reduced-motion: reduce)').matches,
        });
        if (!active) {
          world.setPace('rest');
          return;
        }
        worldRef.current = world;
        if (latest.current.station !== startStation) void world.goTo(latest.current.station);
        world.setPace(latest.current.pace);
        setStatus('ready');
      } catch {
        // No WebGL, or the temple could not load: show the photographed corridor instead.
        if (active) setStatus('flat');
      }
    })();
    return () => {
      active = false;
      worldRef.current?.setPace('rest');
    };
  }, []);

  useEffect(() => {
    const world = worldRef.current;
    if (!world) return;
    let current = true;
    if (pace !== 'rest') world.setPace(pace);
    void world.goTo(station).then(() => {
      if (current) world.setPace(pace);
    });
    return () => {
      current = false;
    };
  }, [station, pace]);

  return (
    <div
      aria-hidden="true"
      className={`temple-backdrop is-${status} ${station === 'gate' ? '' : 'is-inside'}`}
    >
      <canvas ref={canvasRef} />
    </div>
  );
};
