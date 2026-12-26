import { useEffect, useState } from 'react';
import { CopilotWorkspace } from './CopilotWorkspace';
import { clampDockWidth, MAX_DOCK_WIDTH, MIN_DOCK_WIDTH, useCopilotStore } from './store';
import './copilot.css';

export function CopilotDock() {
  const mode = useCopilotStore(s => s.mode);
  const dockWidth = useCopilotStore(s => s.dockWidth);
  const setDockWidth = useCopilotStore(s => s.setDockWidth);
  const [mobile, setMobile] = useState(() => (typeof window !== 'undefined' ? window.innerWidth <= 840 : false));

  useEffect(() => {
    const onResize = (): void => setMobile(window.innerWidth <= 840);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  if (mode !== 'docked') return null;

  if (mobile) {
    return (
      <aside className="copilot-mobile-drawer" aria-label="AI Treasury Copilot" data-testid="copilot-dock-mobile">
        <CopilotWorkspace variant="docked" />
      </aside>
    );
  }

  const startResize = (event: React.PointerEvent<HTMLDivElement>): void => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = dockWidth;
    const onMove = (move: PointerEvent): void => {
      setDockWidth(startWidth + (startX - move.clientX));
    };
    const onUp = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <aside className="copilot-dock" aria-label="AI Treasury Copilot" data-testid="copilot-dock">
      <div
        className="copilot-resize"
        role="separator"
        aria-orientation="vertical"
        aria-label="Resize Copilot panel"
        aria-valuemin={MIN_DOCK_WIDTH}
        aria-valuemax={MAX_DOCK_WIDTH}
        aria-valuenow={dockWidth}
        tabIndex={0}
        onPointerDown={startResize}
        onKeyDown={event => {
          if (event.key === 'ArrowLeft') setDockWidth(clampDockWidth(dockWidth + 24));
          if (event.key === 'ArrowRight') setDockWidth(clampDockWidth(dockWidth - 24));
        }}
      />
      <CopilotWorkspace variant="docked" />
    </aside>
  );
}
