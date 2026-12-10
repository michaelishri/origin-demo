"use client";

import { useEffect, useRef, useState } from "react";
import { createPondScene } from "@/lib/waterScene";

export function Pond() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [hasInteracted, setHasInteracted] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) {
      return;
    }
    const pond = createPondScene(canvas, {
      onFirstInteract: () => setHasInteracted(true),
    });
    return () => pond.dispose();
  }, []);

  return (
    <main className="pond-root">
      <canvas
        ref={canvasRef}
        className="pond-canvas"
        role="img"
        aria-label="Low-poly water. Click or tap to send out ripples, hold and drag to stir the water."
      />
      <p className="pond-title" aria-hidden="true">
        origin
      </p>
      <p
        className={`pond-hint${hasInteracted ? " is-dismissed" : ""}`}
        aria-hidden={hasInteracted}
      >
        Click to ripple &middot; drag to stir the water
      </p>
    </main>
  );
}
